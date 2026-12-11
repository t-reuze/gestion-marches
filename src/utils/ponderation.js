/**
 * ponderation.js
 * Critères de sélection pondérés d'un marché (règlement de consultation) et calcul de la note pondérée.
 *
 * Dans les marchés d'équipements Unicancer, le RC donne par groupe de lots un tableau
 * « Critère / Sous-critères / Pondérations » : aspect technique, clinique, opérationnel, tarifaire, RSE.
 * Le questionnaire technique alimente deux de ces aspects :
 *   - technique     : feuilles « Caractéristiques » (et dérivées : upgrade, consommables, IA…) ;
 *   - opérationnel  : feuilles « Implantation », « SLA », « Formation ».
 * La feuille « Généralités » identifie l'offre : elle n'est pas notée.
 * Les autres aspects (clinique, tarifaire, RSE) sont notés hors questionnaire et saisis à la main.
 */

export const ASPECTS = [
  { cle: 'technique',    label: 'Aspect technique',    source: 'questionnaire' },
  { cle: 'clinique',     label: 'Aspect clinique',     source: 'saisie' },
  { cle: 'operationnel', label: 'Aspect opérationnel', source: 'questionnaire' },
  { cle: 'tarifaire',    label: 'Aspect tarifaire',    source: 'saisie' },
  { cle: 'rse',          label: 'Aspect RSE',          source: 'saisie' },
];
export const labelAspect = cle => ASPECTS.find(a => a.cle === cle)?.label || cle;

const sansAccent = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Aspect noté par une feuille du questionnaire technique ; null si la feuille n'est pas notée. */
export function aspectDeFeuille(nomFeuille) {
  const n = sansAccent(nomFeuille);
  if (/generalit|general information/.test(n)) return null;
  if (/implantation|(?:^|[^a-z])sla(?:[^a-z]|$)|formation|maintenance|support/.test(n)) return 'operationnel';
  return 'technique';
}

function cleAspect(intitule) {
  const n = sansAccent(intitule);
  if (/techni/.test(n)) return 'technique';
  if (/clini|medical|scientif/.test(n)) return 'clinique';
  if (/operation|logisti|organisa|service/.test(n)) return 'operationnel';
  if (/tarif|financ|prix|economi|cout/.test(n)) return 'tarifaire';
  if (/rse|environ|durable|societal/.test(n)) return 'rse';
  return n.replace(/[^a-z]+/g, '-').replace(/^-|-$/g, '') || 'autre';
}

function lireLots(entete) {
  // « 1, 2, 4, 5 » · « Lot 9 - Offre de base… (avec changement de n° de série) » · « 10 à 12 »
  const utile = String(entete).split(/\s[-–]\s|\(/)[0];
  const lots = new Set();
  for (const m of utile.matchAll(/(\d{1,2})\s*(?:à|au|-)\s*(\d{1,2})/g)) for (let i = +m[1]; i <= +m[2] && i < 100; i++) lots.add(i);
  for (const m of utile.matchAll(/\d{1,2}/g)) lots.add(+m[0]);
  return [...lots].sort((a, b) => a - b);
}

/**
 * Lit les tableaux de pondération d'un règlement de consultation (texte brut).
 * @returns {Array<{ lots:number[], libelle:string, criteres:Array<{cle,label,sousCriteres,poids}> }>}
 */
export function parserPonderationsRc(texte) {
  const t = String(texte || '').replace(/\r/g, '');
  const blocs = t.split(/Lot\(s\)\s*:/i).slice(1);
  const groupes = [];
  for (const bloc of blocs) {
    const fin = bloc.search(/\n(?:article|\d+\.\d+\s|\d+\s*[-–.]\s+[A-ZÉ])/i);
    const corps = fin > 0 ? bloc.slice(0, fin) : bloc;
    const entete = corps.split('\n')[0].trim();
    const criteres = [];
    for (const m of corps.matchAll(/ASPECT\s+([^\n]+)\n([\s\S]*?)\n\s*(\d{1,3})\s*%/g)) {
      const cle = cleAspect(m[1]);
      if (criteres.some(c => c.cle === cle)) continue;
      criteres.push({ cle, label: 'Aspect ' + m[1].trim().toLowerCase(), sousCriteres: m[2].split('\n').map(x => x.trim()).filter(Boolean).join(' ; ').slice(0, 300), poids: parseInt(m[3], 10) });
    }
    const lots = lireLots(entete);
    if (criteres.length >= 2 && lots.length) groupes.push({ lots, libelle: entete.slice(0, 140), criteres });
  }
  return groupes;
}

/** Groupe de pondération applicable à un lot (le premier qui le cite). */
export const ponderationDuLot = (groupes, lot) => (groupes || []).find(g => g.lots.includes(Number(lot))) || null;

// ── Mémorisation par marché ──
const cleStockage = id => 'gm-ponderation-' + id;
export function chargerPonderation(marcheId) {
  try { return JSON.parse(localStorage.getItem(cleStockage(marcheId)) || 'null') || { groupes: [], source: '', manuelles: {} }; }
  catch { return { groupes: [], source: '', manuelles: {} }; }
}
export function enregistrerPonderation(marcheId, p) {
  try { localStorage.setItem(cleStockage(marcheId), JSON.stringify(p)); } catch { /* quota */ }
}

/**
 * Note pondérée de chaque offre sur un lot.
 * - aspects « questionnaire » : moyenne des notes saisies sur les questions des feuilles correspondantes ;
 * - autres aspects : note saisie à la main (manuelles[lot][offre][aspect]).
 * @returns {Object<string, { parAspect: Object<string, {note:number|null, notees:number, total:number}>, note:number|null, poidsRenseigne:number, poidsTotal:number }>}
 */
export function notesPonderees({ questions, vendors, lot, groupe, manuelles = {} }) {
  const out = {};
  const duLot = questions.filter(q => (q.lotNum ?? 0) === Number(lot));
  for (const v of vendors) {
    const parAspect = {}; let somme = 0, poidsRenseigne = 0, poidsTotal = 0;
    for (const c of groupe.criteres) {
      poidsTotal += c.poids;
      let note = null, notees = 0, total = 0;
      if (ASPECTS.find(a => a.cle === c.cle)?.source === 'questionnaire') {
        const qs = duLot.filter(q => aspectDeFeuille(q.chapitre || q.methode || '') === c.cle && !q.skipped?.[v.name]);
        const notes = qs.map(q => q.notes?.[v.name]).filter(n => n !== null && n !== undefined && !isNaN(n));
        total = qs.length; notees = notes.length;
        note = notes.length ? notes.reduce((a, b) => a + b, 0) / notes.length : null;
      } else {
        const m = manuelles?.[lot]?.[v.name]?.[c.cle];
        note = m === '' || m === null || m === undefined || isNaN(Number(m)) ? null : Math.max(0, Math.min(5, Number(m)));
      }
      parAspect[c.cle] = { note, notees, total };
      if (note !== null) { somme += note * c.poids; poidsRenseigne += c.poids; }
    }
    out[v.name] = { parAspect, note: poidsRenseigne ? somme / poidsRenseigne : null, poidsRenseigne, poidsTotal };
  }
  return out;
}
