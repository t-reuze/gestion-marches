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
    ['chiffrage', 'Chiffrage', m => processChiffrageFolder(dirHandle, marcheId, m)],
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
