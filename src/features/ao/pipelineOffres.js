/**
 * pipelineOffres.js
 * Lecture automatique des offres après la sélection du dossier : prix (BPU),
 * questionnaire technique, questionnaire RSE. Sert aussi les exports Excel et
 * la préparation de la notation, pour que l'acheteur n'ait rien à lancer à la main.
 */
import * as XLSX from 'xlsx';
import { processBpuFolder, processQuestionnaireFolder, processChiffrageFolder } from '../../utils/analysePipeline/index.js';
import { arborescenceNormalisee } from '../../utils/normaliserOffres.js';

/** Résultats par marché, gardés en mémoire tant que la page reste ouverte. */
const cache = new Map();
export const lirePipeline = marcheId => cache.get(marcheId) || null;

/**
 * Lit prix, questionnaire technique et questionnaire RSE. Une étape qui échoue
 * (aucun fichier de ce type dans le dossier) n'empêche pas les autres.
 */
export async function lancerPipelineOffres({ dirHandle, marcheId, onEtape = () => {} }) {
  const nomDossier = dirHandle?.name;
  dirHandle = (await arborescenceNormalisee(dirHandle)).racine;
  const res = { dossier: nomDossier || '', bpu: [], qt: [], rse: [], chiffrage: [], erreurs: {} };
  // onEtape reçoit { n, total, libelle, detail } : de quoi afficher « étape 2 sur 4 » et le fichier en cours
  const etapes = [
    ['bpu', 'Prix', m => processBpuFolder(dirHandle, marcheId, m)],
    ['qt', 'Questionnaire technique', m => processQuestionnaireFolder(dirHandle, 'QT', 'QT', marcheId, m)],
    ['rse', 'Questionnaire RSE', m => processQuestionnaireFolder(dirHandle, 'RSE', 'RSE', marcheId, m)],
  ];
  for (let i = 0; i < etapes.length; i++) {
    const [cle, libelle, fn] = etapes[i];
    const dire = detail => onEtape({ n: i + 1, total: etapes.length, libelle, detail: String(detail || '') });
    dire('recherche des fichiers…');
    try { res[cle] = await fn(dire); }
    catch (e) { res.erreurs[cle] = String(e?.message || e); }
  }
  cache.set(marcheId, res);
  return res;
}

/** Nombre de fournisseurs réellement lus (au moins un prix / une réponse). */
export function resumePipeline(res) {
  if (!res) return null;
  // Une variante (« Fournisseur — Variante 1 ») ne compte pas comme un fournisseur de plus
  const noms = rs => new Set(rs.map(r => r.fournisseurBase || r.fournisseur)).size;
  const avecPrix = res.bpu.filter(r => Object.values(r.lots || {}).some(l => (l.meta?.stats?.filled || 0) > 0));
  const avecRep = rs => rs.filter(r => Object.values(r.sections || {}).some(s => (s.stats?.answered || 0) > 0));
  const variantes = rs => rs.filter(r => r.variante).length;
  return { prix: noms(avecPrix), qt: noms(avecRep(res.qt)), rse: noms(avecRep(res.rse)), variantesPrix: variantes(avecPrix), variantesQt: variantes(avecRep(res.qt)) };
}

/**
 * Tableau comparatif (format de l'onglet Chiffrage) à partir d'annexes lues sur un dossier brut :
 * { 'Lot 1': { compiled: [[en-têtes], …lignes], supNames } }.
 */
export function comparatifDepuisPrix(resultats) {
  const out = {};
  const lots = [...new Set(resultats.flatMap(r => Object.keys(r.lots || {})))].sort((a, b) => Number(a) - Number(b));
  for (const lot of lots) {
    const fs = resultats.filter(r => (r.lots?.[lot]?.meta?.stats?.filled || 0) > 0);
    if (!fs.length) continue;
    const lignes = new Map();
    for (const f of fs) for (const l of f.lots[lot].lignes || []) {
      if (l.puHT == null && l.totalHT == null) continue;
      const k = cle(l.ref) + '|' + cle(l.designation) + '|' + cle(l.unite);
      if (!lignes.has(k)) lignes.set(k, { ref: l.ref || '', designation: l.designation || '', unite: l.unite || '', par: {} });
      lignes.get(k).par[f.fournisseur] = l.puHT ?? l.totalHT;
    }
    if (!lignes.size) continue;
    const supNames = fs.map(f => f.fournisseur);
    out[Number(lot) ? `Lot ${lot}` : 'Chiffrage'] = {
      supNames,
      compiled: [['Référence', 'Désignation', 'Unité / précision', ...supNames], ...[...lignes.values()].map(l => [l.ref, l.designation, l.unite, ...supNames.map(n => l.par[n] ?? '')])],
    };
  }
  return out;
}

const nombre = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
/** Prix net d'une ligne : prix remisé s'il est lu, sinon PU HT moins la remise, sinon PU HT. */
export function prixNet(l) {
  if (!l) return null;
  const t = nombre(l.totalHT), p = nombre(l.puHT), r = nombre(l.remise);
  if (t != null) return t;
  if (p != null && r != null && r > 0 && r < 1) return Math.round(p * (1 - r) * 100) / 100;
  return p;
}

/**
 * Récapitulatif des prix lus, lot par lot.
 * Pour chaque lot : les offres qui ont chiffré au moins une ligne, la liste des articles
 * alignés entre offres (même référence + même désignation), et par offre :
 * - nombre d'articles chiffrés ;
 * - total sur les articles chiffrés par TOUTES les offres du lot (« panier commun »),
 *   seule base de comparaison juste quand les offres ne chiffrent pas les mêmes lignes ;
 * Pas de total prix × quantités : la colonne lue comme quantité est souvent un conditionnement.
 */
const SEUIL_COMMUNS = 3;
export function synthesePrix(bpu = []) {
  const lots = [...new Set(bpu.flatMap(r => Object.keys(r.lots || {})))].sort((a, b) => Number(a) - Number(b));
  const out = [];
  for (const lot of lots) {
    const offres = bpu.filter(r => (r.lots?.[lot]?.lignes || []).some(l => prixNet(l) != null));
    if (!offres.length) continue;
    const articles = new Map();
    for (const f of offres) { const vu = new Map(); for (const l of f.lots[lot].lignes || []) {
      const net = prixNet(l);
      if (net == null && !l.mention) continue;
      // Alignement sur la désignation : chaque candidat met souvent sa propre référence devant la même ligne
      // du modèle. Une désignation répétée est alignée par rang d'apparition (1re, 2e…).
      const base = cle(l.designation) || cle(l.ref);
      const nieme = (vu.get(base) || 0) + 1; vu.set(base, nieme);
      const k = base + '#' + nieme;
      if (!articles.has(k)) articles.set(k, { cle: k, ref: l.ref || '', designation: String(l.designation || '').trim(), unite: l.unite || '', par: {} });
      const a = articles.get(k);
      // Une même ligne présente deux fois chez un candidat : on garde la première chiffrée
      if (a.par[f.fournisseur]?.net == null) a.par[f.fournisseur] = { net, pu: nombre(l.puHT), remise: nombre(l.remise), quantite: nombre(l.quantite), mention: l.mention || '' };
    } }
    const noms = offres.map(f => f.fournisseur);
    const liste = [...articles.values()];
    for (const a of liste) {
      const prix = noms.map(n => a.par[n]?.net).filter(v => v != null);
      a.min = prix.length > 1 ? Math.min(...prix) : null;
      a.nbPrix = prix.length;
    }
    const communs = liste.filter(a => a.nbPrix === noms.length);
    // Classement seulement sur une base commune suffisante : au moins 3 articles chiffrés par toutes
    // les offres, pour un total non nul. En deçà, un total sur 1 ou 2 lignes serait trompeur.
    const classable = noms.length > 1 && communs.length >= SEUIL_COMMUNS && communs.some(a => noms.some(n => a.par[n].net > 0));
    const synth = offres.map(f => {
      const n = f.fournisseur;
      const chiffres = liste.filter(a => a.par[n]?.net != null);
      return {
        fournisseur: n,
        fournisseurBase: f.fournisseurBase || n,
        variante: f.variante || '',
        fichier: f.sourceFile || '',
        articles: chiffres.length,
        mentions: liste.filter(a => a.par[n] && a.par[n].net == null && a.par[n].mention).length,
        panier: classable ? communs.reduce((s, a) => s + a.par[n].net, 0) : null,
        moinsCher: liste.filter(a => a.min != null && a.par[n]?.net === a.min).length,
      };
    });
    const refPanier = Math.min(...synth.map(s => s.panier).filter(v => v != null));
    for (const s of synth) s.ecart = s.panier != null && Number.isFinite(refPanier) && refPanier > 0 ? (s.panier - refPanier) / refPanier : null;
    synth.sort((a, b) => (a.panier ?? Infinity) - (b.panier ?? Infinity) || b.articles - a.articles);
    out.push({ lot: Number(lot) || 0, lots: [Number(lot) || 0], offres: synth, articles: liste, communs: communs.length, classable });
  }
  // Un même bordereau qui couvre plusieurs lots (« Lots 13-14-15 ») est lu une fois par lot :
  // les lots identiques (mêmes offres, mêmes prix) sont regroupés en une seule entrée.
  const signature = L => L.offres.map(o => o.fournisseur + ':' + o.articles).sort().join('|') + '#' + L.articles.map(a => a.cle + '=' + Object.values(a.par).map(x => x.net).join(',')).join(';');
  const groupes = [];
  for (const L of out) {
    const g = groupes.find(x => x.sig === signature(L));
    if (g) g.L.lots.push(L.lot); else groupes.push({ sig: signature(L), L });
  }
  for (const { L } of groupes) L.libelle = L.lots[0] ? (L.lots.length > 1 ? 'Lots ' : 'Lot ') + L.lots.join(', ') : 'Sans lot';
  return groupes.map(g => g.L);
}

// ── Exports Excel ─────────────────────────────────────────────────────────────

const nomFeuille = (s, pris) => {
  let n = String(s).replace(/[\\/?*[\]:]/g, ' ').slice(0, 31).trim() || 'Feuille';
  let i = 2; const base = n.slice(0, 27);
  while (pris.has(n.toLowerCase())) n = `${base} (${i++})`;
  pris.add(n.toLowerCase());
  return n;
};
const cle = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\w]+/g, ' ').trim();
const largeurs = (ws, ls) => { ws['!cols'] = ls.map(w => ({ wch: w })); };

function telecharger(wb, nom) {
  XLSX.writeFile(wb, nom.replace(/[\\/:*?"<>|]/g, '_'));
}

/** Prix : une feuille par lot, une ligne par article, trois colonnes par fournisseur. */
export function exporterPrix(bpu, nomMarche = 'marche') {
  const lots = [...new Set(bpu.flatMap(r => Object.keys(r.lots || {})))].sort((a, b) => Number(a) - Number(b));
  if (!lots.length) return false;
  const wb = XLSX.utils.book_new(); const pris = new Set();
  for (const lot of lots) {
    const fournisseurs = bpu.filter(r => r.lots?.[lot]);
    const lignes = new Map();
    for (const f of fournisseurs) {
      for (const l of f.lots[lot].lignes || []) {
        if (l.puHT == null && l.totalHT == null && !String(l.designation || '').trim()) continue;
        const k = cle(l.ref) + '|' + cle(l.designation);
        if (!lignes.has(k)) lignes.set(k, { ref: l.ref || '', designation: l.designation || '', unite: l.unite || '', par: {} });
        lignes.get(k).par[f.fournisseur] = l;
      }
    }
    const entete = ['Référence', 'Désignation', 'Unité'];
    for (const f of fournisseurs) entete.push(`${f.fournisseur} — PU HT`, `${f.fournisseur} — Remise`, `${f.fournisseur} — Prix remisé HT`);
    const aoa = [entete];
    for (const l of lignes.values()) {
      const row = [l.ref, l.designation, l.unite];
      for (const f of fournisseurs) {
        const x = l.par[f.fournisseur];
        const net = x ? (x.totalHT ?? (x.puHT != null && x.remise != null ? Math.round(x.puHT * (1 - x.remise) * 100) / 100 : null)) : null;
        row.push(x?.puHT ?? (x?.mention || ''), x?.remise ?? '', net ?? (x?.mention || ''));
      }
      aoa.push(row);
    }
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    largeurs(ws, [16, 60, 14, ...fournisseurs.flatMap(() => [16, 12, 18])]);
    XLSX.utils.book_append_sheet(wb, ws, nomFeuille(Number(lot) ? `Lot ${lot}` : 'Prix', pris));
  }
  telecharger(wb, `${nomMarche} - Prix compilés.xlsx`);
  return true;
}

/** Questionnaire : une feuille par lot (ou une seule), une ligne par question, une colonne par fournisseur. */
export function exporterQuestionnaire(resultats, type, nomMarche = 'marche') {
  const parLot = new Map();
  for (const r of resultats) {
    for (const sec of Object.values(r.sections || {})) {
      if (!(sec.stats?.answered > 0)) continue;
      // Le questionnaire RSE vaut pour toute l'offre : une seule feuille, quel que soit le nom de l'onglet
      const lot = type === 'RSE' ? 0 : (sec.lotNum ?? 0);
      if (!parLot.has(lot)) parLot.set(lot, { fournisseurs: new Set(), questions: new Map() });
      const g = parLot.get(lot);
      g.fournisseurs.add(r.fournisseur);
      for (const it of sec.items || []) {
        const q = String(it.question || '').trim(); if (!q) continue;
        const k = cle(q);
        if (!g.questions.has(k)) g.questions.set(k, { chapitre: it.theme || sec.sheetSource || '', question: q, rep: {} });
        g.questions.get(k).rep[r.fournisseur] = String(it.reponse ?? '').trim();
      }
    }
  }
  if (!parLot.size) return false;
  const wb = XLSX.utils.book_new(); const pris = new Set();
  for (const lot of [...parLot.keys()].sort((a, b) => a - b)) {
    const g = parLot.get(lot); const fs = [...g.fournisseurs];
    const aoa = [['Chapitre', 'Question', ...fs]];
    for (const q of g.questions.values()) aoa.push([q.chapitre, q.question, ...fs.map(f => q.rep[f] ?? '')]);
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    largeurs(ws, [26, 70, ...fs.map(() => 40)]);
    XLSX.utils.book_append_sheet(wb, ws, nomFeuille(lot ? `Lot ${lot}` : (type === 'RSE' ? 'RSE' : 'Questionnaire'), pris));
  }
  telecharger(wb, `${nomMarche} - ${type === 'RSE' ? 'Questionnaire RSE' : 'Questionnaire technique'} compilé.xlsx`);
  return true;
}

/** Pièces reçues : le tableau fournisseurs × pièces, avec les contacts. */
export function exporterPieces(annuaire, docLabels, nomMarche = 'marche') {
  if (!annuaire?.length) return false;
  const etat = v => {
    const s = String(v || '').trim().toLowerCase();
    if (!s || s.startsWith('non')) return 'Non fournie';
    if (s.startsWith('vide')) return 'Vide';
    if (s.startsWith('partiel')) return 'Partielle' + (s.length > 7 ? ' (' + s.slice(8) + ')' : '');
    return 'Fournie';
  };
  const cols = (docLabels || []).filter(l => l !== 'Lots positionnés');
  const aoa = [['Fournisseur', ...cols, 'Contact', 'Fonction', 'Téléphone', 'Mail']];
  for (const r of annuaire) {
    const c = (r._contacts && r._contacts[0]) || { prenom: r.PRENOM, nom: r.NOM, fonction: r.FONCTION, tel: r.TEL, mail: r.MAIL };
    aoa.push([r['Nom fournisseur'], ...cols.map(l => etat(r[l])), [c.prenom, c.nom].filter(Boolean).join(' '), c.fonction || '', c.tel || '', c.mail || '']);
  }
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  largeurs(ws, [30, ...cols.map(() => 16), 26, 26, 18, 32]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Pièces reçues');
  const contacts = [['Fournisseur', 'Prénom', 'Nom', 'Fonction', 'Téléphone', 'Mail']];
  for (const r of annuaire) for (const c of (r._contacts || [])) contacts.push([r['Nom fournisseur'], c.prenom || '', c.nom || '', c.fonction || '', c.tel || '', c.mail || '']);
  if (contacts.length > 1) { const w2 = XLSX.utils.aoa_to_sheet(contacts); largeurs(w2, [30, 18, 22, 30, 18, 34]); XLSX.utils.book_append_sheet(wb, w2, 'Contacts'); }
  telecharger(wb, `${nomMarche} - Pièces reçues.xlsx`);
  return true;
}
