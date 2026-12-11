/**
 * index.js
 * Point d'entrée du pipeline d'analyse — orchestration complète.
 *
 * Entrée : un dossier sélectionné par l'utilisateur (FileSystemDirectoryHandle)
 * Sortie : Map<fournisseur, StandardizedBPU>
 */
import XLSX from 'xlsx-js-style';
import { normalizeSheet, normStr } from './normalize.js';
import { detectDocType, readWorkbook, fournisseurFromFilename } from './ingest.js';
import { extractComplementBase } from '../analyseFolder.js';
import { mapBpuHeaders, applyBpuMapping } from './mappers/bpuMapper.js';
import {
  emptyStandardizedBPU,
  emptyStandardizedBpuLot,
  BPU_REQUIRED_FIELDS,
} from './schemas.js';
import { loadMapping, headersMatch } from './mappingStore.js';

/** Classe un nom de fichier dans une catégorie (BPU/QT/RSE/Chiffrage/Contacts/Candidature/Autres). */
function classifyFileName(name) {
  const l = name.toLowerCase();
  if (/standardis/i.test(l)) return null;
  // Ordre important : les catégories thématiques (RSE, QT, Contacts, Chiffrage)
  // l'emportent sur "BPU/Annexe 5" car certains fichiers RSE/QT contiennent
  // aussi "Annexe 5" dans leur nom (ex: "Annexe 5 - Questionnaire DD").
  // Un nom qui dit « BPU » ou « bordereau » l'emporte sur le numéro d'annexe (l'annexe 4 est la fiche
  // contacts dans certains marchés, le bordereau de prix dans d'autres)
  if (/(?:^|[\s_\-])bpu(?:[\s_\-.]|$)|bordereau|borderau/i.test(l) && !/questionnaire|contact|rse|durable/i.test(l)) return 'BPU';
  if (/contact|annexe.?4|interlocuteur|coordonn|referent|correspondant/i.test(l)) return 'Contacts';
  if (/rse|developpement.?durable|d[eé]veloppement.?durable|durable|environn/i.test(l)) return 'RSE';
  // « Annexe 1 » seulement : « Annexe 11 », « Annexe 17 », « Annexe 18 » sont d'autres pièces
  if (/(?:^|[\s_\-])qtl?(?:[\s_\-.]|$)|questionnaire.?tech|questionnaire.?technique|annexe.?1(?!\d)/i.test(l)) return 'QT';
  // Fallback : un fichier "questionnaire" sans mot-clé RSE/durable → probablement un QT
  // (sauf le questionnaire de sécurité informatique « A2 / AFIB », qui est une autre annexe)
  if (/questionnaire/i.test(l) && !/rse|durable|environn|afib|s[ée]curit|cyber/i.test(l)) return 'QT';
  if (/chiffrage|annexe.?3|mission.?type|simulation/i.test(l)) return 'Chiffrage';
  if (/bpu|annexe.?5|bordereau|borderau/i.test(l)) return 'BPU';
  if (/dc1|dc2|kbis|rib|attestation|urssaf|ccap|cctp|attri|engagement|delegation|signe/i.test(l)) return 'Candidature';
  return 'Autres';
}

const SKIP_DIRS = new Set(['standardises', 'compilation', '__pycache__', 'node_modules',
  'consignes', 'instructions', 'template', 'modele', 'modeles']);

/**
 * Récupère les fichiers xlsx dans un sous-dossier nommé (ex: BPU/, QT/).
 * Si le sous-dossier n'existe pas → rangement virtuel : descend récursivement
 * dans les dossiers fournisseurs et classifie chaque fichier par catégorie.
 */
/**
 * Descend dans un dossier enveloppe : un sous-dossier unique qui contient lui-même
 * les dossiers des fournisseurs (ex. « 5. Offres / Offres cyber / <fournisseur> »),
 * même si un fichier (tableau d'ouverture des plis…) est posé à côté de lui.
 */
async function resolveOffersRoot(rootHandle) {
  let root = rootHandle;
  for (let depth = 0; depth < 3; depth++) {
    const dirs = [];
    for await (const [name, handle] of root.entries()) {
      if (handle.kind === 'directory' && !name.startsWith('.') && !name.startsWith('~')) dirs.push({ name, handle });
    }
    if (dirs.length !== 1 || /^lot\s*\d+$/i.test(dirs[0].name.trim()) || SKIP_DIRS.has(normStr(dirs[0].name))) break;
    let inner = 0;
    for await (const [, h] of dirs[0].handle.entries()) if (h.kind === 'directory') inner++;
    if (inner < 2) break;
    root = dirs[0].handle;
  }
  return root;
}

async function listXlsxInSubdir(rootHandle, subdirName) {
  const norm = s => normStr(s);
  rootHandle = await resolveOffersRoot(rootHandle);
  // 1. Chemin direct : sous-dossier explicite
  let target = null;
  for await (const [name, handle] of rootHandle.entries()) {
    if (handle.kind === 'directory' && norm(name) === norm(subdirName)) {
      target = handle;
      break;
    }
  }
  if (target) {
    const out = [];
    for await (const [name, handle] of target.entries()) {
      if (handle.kind === 'file' && /\.(?:xlsx|xlsm|xls)$/i.test(name) && !name.startsWith('~')) {
        out.push({ name, handle });
      }
    }
    if (out.length) return out.sort((a, b) => a.name.localeCompare(b.name));
  }
  // 2. Fallback : rangement virtuel — scan récursif + classification par nom
  const wanted = norm(subdirName);
  const gathered = [];
  const isLotDir = (n) => /^lot\s*\d+$/i.test(n.trim());
  async function walk(dir, depth = 0, supplierName = null, lotDossier = null) {
    if (depth > 6) return;
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === 'directory') {
        if (name.startsWith('.') || SKIP_DIRS.has(norm(name)) || /^\d{0,2}[\s_\-]*(?:zips?|archives?)$/i.test(name.trim())) {
          continue; // dossiers techniques et archives des plis (« 00 zip »)
        }
        // Détecte les dossiers "complément XX Fournisseur" → rattache au fournisseur de base
        const resolvedName = extractComplementBase(name) || name;
        const nextSup = supplierName || (depth >= 0 && !isLotDir(name) ? resolvedName : null);
        // Dossier « Lot 3 », « LOT 3 PPE045 … », « Lot13_Produit » : les fichiers qu'il contient relèvent de ce lot
        const ml = name.match(/^\s*lots?[\s_\-]*(?:n[°o]\s*)?(\d{1,2})(?!\d)/i);
        await walk(handle, depth + 1, nextSup, ml ? parseInt(ml[1], 10) : lotDossier);
      } else if (handle.kind === 'file') {
        if (!/\.(?:xlsx|xlsm|xls)$/i.test(name) || name.startsWith('~')) continue;
        const cat = classifyFileName(name);
        if (!cat) continue;
        if (norm(cat) !== wanted) continue;
        // Préfixe le nom du fichier par le fournisseur pour que les compileurs
        // puissent extraire le supplier name via fournisseurFromFilename().
        const sup = supplierName ? supplierName.replace(/\s+(ok|OK|valid[eé])\s*$/i, '').replace(/[\s\-_]+non[\s\-_]*conformes?\s*$/i, '').trim() : '';
        const safeSup = sup.replace(/[\\/:*?"<>|]/g, '_');
        const fileName = sup ? `${safeSup} - ${name}` : name;
        gathered.push({ name: fileName, handle, _originalName: name, _lotDossier: lotDossier });
      }
    }
  }
  await walk(rootHandle);
  return gathered.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Étiquette d'offre lue dans un nom de fichier : « Base », « Variante 1 », « Option Create »,
 * ou le produit entre parenthèses (« (VIP6 AI) »). null si le nom n'en porte pas.
 */
export function etiquetteVariante(nom) {
  const n = String(nom || '').replace(/\.xlsx?$/i, '');
  let m;
  if ((m = n.match(/variante?s?[\s_\-]*(\d+)/i))) return 'Variante ' + parseInt(m[1], 10);
  if ((m = n.match(/(?:^|[\s_\-])v(?:ar)?[\s_\-]?([1-9])(?![.,]\d)(?=[\s_\-.)]|$)/i))) return 'Variante ' + m[1];
  if (/variant/i.test(n)) return 'Variante';
  if ((m = n.match(/(?:^|[\s_\-])opt(?:ion)?[\s_\-]*([A-Za-z0-9]{2,})/i))) return 'Option ' + m[1];
  if (/(?:^|[\s_\-(])base(?=[\s_\-.)]|$)/i.test(n)) return 'Base';
  // Produit entre parenthèses en fin de nom ; pas un numéro de copie ni une mention de version ou de signature
  if ((m = n.match(/\(([^)]{2,40})\)\s*$/)) && !/^\d+$|version|copie|copy|final|sign|maj|modifi|20\d\d/i.test(m[1].trim())) return m[1].trim();
  return null;
}

/**
 * Répartit les fichiers d'un même fournisseur quand plusieurs répondent au même lot (offre de base
 * et variantes) : l'offre principale reste sous le nom du fournisseur, chaque variante devient une
 * offre à part, « Fournisseur — Variante 1 », pour être comparée et notée séparément.
 * @param {Array} resultats  un résultat par fichier ({ fournisseur, sourceFile, _nomOriginal, … })
 * @param {(r)=>Array<[string, number|null, any]>} blocsDe  [clé du bloc, lot, bloc] pour chaque lot / section du fichier
 * @param {(r, cle, bloc)=>void} poser  range un bloc dans un résultat
 * @param {(bloc)=>number} poids  mesure de remplissage (pour départager les doublons)
 */
function repartirVariantes(resultats, blocsDe, poser, poids, vide) {
  const parFournisseur = new Map();
  for (const r of resultats) {
    const k = (r.fournisseur || '').toLowerCase().trim();
    if (!parFournisseur.has(k)) parFournisseur.set(k, []);
    parFournisseur.get(k).push(r);
  }
  const sortie = [];
  for (const fichiers of parFournisseur.values()) {
    const principal = { ...fichiers[0], ...vide(fichiers[0]) };
    const variantes = new Map(); // étiquette → résultat
    // Fichiers candidats par lot
    const parLot = new Map();
    for (const f of fichiers) for (const [, lot] of blocsDe(f)) {
      const kl = lot == null ? 'sans' : String(lot);
      if (!parLot.has(kl)) parLot.set(kl, new Set());
      parLot.get(kl).add(f);
    }
    const role = new Map(); // `${lot}|${index fichier}` → étiquette ('' = offre principale)
    for (const [kl, set] of parLot) {
      const cands = [...set];
      if (kl === 'sans' || cands.length === 1) { cands.forEach(f => role.set(kl + '|' + fichiers.indexOf(f), '')); continue; }
      const etiq = cands.map(f => etiquetteVariante(f._nomOriginal || f.sourceFile));
      // Seuls les fichiers dont le nom annonce une variante ou une option deviennent une offre à part.
      // Les autres (copies d'un même fichier dans plusieurs dossiers, versions successives) restent
      // fusionnés dans l'offre principale, où le plus rempli l'emporte.
      const aBase = etiq.some(e => !e || e === 'Base');
      cands.forEach((f, i) => {
        const e = etiq[i];
        const principalFauteDeBase = !aBase && i === 0; // que des variantes : la première tient lieu d'offre principale
        role.set(kl + '|' + fichiers.indexOf(f), (!e || e === 'Base' || principalFauteDeBase) ? '' : e);
      });
    }
    fichiers.forEach((f, idx) => {
      for (const [cle, lot, bloc] of blocsDe(f)) {
        const e = role.get((lot == null ? 'sans' : String(lot)) + '|' + idx) || '';
        let cible = principal;
        if (e) {
          if (!variantes.has(e)) variantes.set(e, { ...f, ...vide(f), fournisseur: `${f.fournisseur} — ${e}`, fournisseurBase: f.fournisseur, variante: e });
          cible = variantes.get(e);
        }
        poser(cible, cle, bloc, poids);
      }
    });
    sortie.push(principal, ...variantes.values());
  }
  return sortie;
}

/**
 * Détecte les feuilles "Lot N" d'un workbook.
 * @returns Map<lotNum, sheetName>
 */
function detectLotSheets(wb) {
  const lots = new Map();
  for (const sn of wb.SheetNames) {
    // « Lot 2 », mais aussi une feuille commune à plusieurs lots : « Lots13-14-15_Base »
    const m = normStr(sn).match(/lots?\s*(\d{1,2}(?:\s*[\s,&\-]\s*\d{1,2}(?!\d))*)/);
    // Plusieurs feuilles pour un même lot (« Lot 2 - TJM », « Lot 2 - Cas d'usage ») : on garde la première,
    // qui porte la grille de prix unitaires.
    if (m) for (const x of m[1].match(/\d+/g)) if (!lots.has(parseInt(x, 10))) lots.set(parseInt(x, 10), sn);
  }
  return lots;
}

/**
 * Pipeline complet pour un fichier BPU.
 * @param {FileSystemFileHandle} fileHandle
 * @param {string} filename
 * @param {string} marcheId - pour lookup mapping persisté
 * @returns {Promise<StandardizedBPU>}
 */
export async function processBpuFile(fileHandle, filename, marcheId) {
  const wb = await readWorkbook(fileHandle);
  const fournisseur = fournisseurFromFilename(filename);
  const result = emptyStandardizedBPU(fournisseur, filename);

  const detection = detectDocType(wb);
  result.meta.detectedType = detection.type;

  const lotSheets = detectLotSheets(wb);
  if (!lotSheets.size) {
    // Pas de feuilles "Lot N" — on essaie quand même la première feuille
    const firstSheet = wb.SheetNames[0];
    // Le lot peut être écrit en tête de feuille (« Lot 13 : Solutions d'intelligence artificielle »)
    // ou dans le nom du fichier (« …_Lot13_… », « PPE047_L13_… »).
    let lotDeduit = 0;
    if (firstSheet) {
      const tete = sheetToMatrix(wb.Sheets[firstSheet]).slice(0, 20);
      for (const row of tete) {
        for (const c of row || []) {
          const m = typeof c === 'string' && c.match(/^\s*lot\s*(?:n[°o]\s*)?(\d{1,2})\s*(?:[:\-–—]|$)/i);
          if (m) { lotDeduit = parseInt(m[1], 10); break; }
        }
        if (lotDeduit) break;
      }
      if (!lotDeduit) {
        const m = String(filename || '').match(/lots?[\s_\-]*(?:n[°o]\s*)?(\d{1,2})(?!\d)/i) || String(filename || '').match(/(?:^|[\s_\-])L0?(\d{1,2})(?=[\s_\-.])/);
        if (m) lotDeduit = parseInt(m[1], 10);
      }
    }
    if (firstSheet) lotSheets.set(lotDeduit, firstSheet);
  }

  let totalConf = 0;
  let lotCount = 0;

  for (const [lotNum, sheetName] of lotSheets.entries()) {
    const ws = wb.Sheets[sheetName];
    const { headers, dataRows, headerRowIdx } = normalizeSheet(ws);
    if (headerRowIdx < 0 || !headers.length) continue;

    // Lookup mapping persisté
    let mapping;
    let confidence;
    let unmapped = [];
    let missing = [];
    let ambiguous = [];
    let userValidated = false;

    const saved = loadMapping(marcheId, fournisseur, 'BPU', lotNum);
    if (saved && headersMatch(saved.headers, headers)) {
      mapping = saved.mapping;
      confidence = 1.0;
      userValidated = true;
      missing = BPU_REQUIRED_FIELDS.filter(f => !(f in mapping));
    } else {
      const auto = mapBpuHeaders(headers);
      mapping = auto.mapping;
      confidence = auto.confidence;
      unmapped = auto.unmapped;
      missing = auto.missing;
      ambiguous = auto.ambiguous;
    }

    // Bordereau au forfait : une seule colonne « Montant € HT », pas de prix unitaire.
    // Le montant tient lieu de prix de la ligne.
    if (!userValidated && mapping.puHT == null && mapping.remise == null && mapping.totalHT != null) {
      const { totalHT, ...reste } = mapping;
      mapping = { ...reste, puHT: totalHT };
      missing = missing.filter(f => f !== 'puHT' && f !== 'remise');
      confidence = Math.max(confidence, 0.6);
    }
    // Colonne des libellés sans intitulé (grilles « profil | TJM | TVA | TTC ») :
    // on prend, à gauche du prix, la colonne qui contient le plus de texte.
    if (!userValidated && mapping.designation == null && mapping.puHT != null) {
      let best = -1, bestN = 0;
      for (let c = 0; c < mapping.puHT; c++) {
        if (Object.values(mapping).includes(c)) continue;
        const n = dataRows.filter(r => r && r[c] != null && /[a-zà-ÿ]{3}/i.test(String(r[c]))).length;
        if (n > bestN) { best = c; bestN = n; }
      }
      if (best >= 0 && bestN >= 2) mapping = { ...mapping, designation: best };
    }

    const { lignes, stats } = applyBpuMapping(dataRows, mapping);
    if (!lignes.length) continue;
    // Fournisseur non positionné sur ce lot : aucune ligne avec prix renseigné
    if ((stats.filled || 0) + (stats.partial || 0) === 0) continue;

    const lot = emptyStandardizedBpuLot(sheetName, headerRowIdx);
    lot.lignes = lignes;
    lot.meta.mappingConfidence = confidence;
    lot.meta.unmappedHeaders = unmapped;
    lot.meta.missingFields = missing;
    lot.meta.ambiguous = ambiguous;
    lot.meta.headers = headers;
    lot.meta.userValidated = userValidated;
    lot.meta.mapping = mapping;
    lot.meta.stats = stats;
    result.lots[lotNum] = lot;

    totalConf += confidence;
    lotCount++;
  }

  result.meta.overallConfidence = lotCount > 0 ? totalConf / lotCount : 0;
  result.meta.userValidated = Object.values(result.lots).every(l => l.meta.userValidated);
  return result;
}

/**
 * Traite tout un dossier BPU/.
 * @param {FileSystemDirectoryHandle} rootHandle
 * @param {string} marcheId
 * @param {function} onProgress
 * @returns {Promise<StandardizedBPU[]>}
 */
export async function processBpuFolder(rootHandle, marcheId, onProgress = () => {}) {
  // BPU principal (Annexe 5)
  const filesBpu = await listXlsxInSubdir(rootHandle, 'BPU');
  // Chiffrage (Annexe 3) — fallback de positionnement quand l'Annexe 5 est vide
  let filesChiffrage = [];
  try { filesChiffrage = await listXlsxInSubdir(rootHandle, 'Chiffrage'); } catch (_) {}
  const allFiles = [...filesBpu, ...filesChiffrage.map(f => ({ ...f, _chiffrage: true }))];
  if (!allFiles.length) {
    throw new Error('Aucun fichier .xlsx trouvé dans le sous-dossier BPU/');
  }

  // Un résultat par fichier, puis répartition entre offre principale et variantes
  const parFichier = [];
  for (let i = 0; i < allFiles.length; i++) {
    const { name, handle, _chiffrage, _originalName } = allFiles[i];
    onProgress(`${i + 1}/${allFiles.length} — ${name}`);
    try {
      const std = await processBpuFile(handle, name, marcheId);
      if (_chiffrage) std.meta.fromChiffrage = true;
      std._nomOriginal = _originalName || name;
      parFichier.push(std);
    } catch (e) {
      parFichier.push({
        fournisseur: fournisseurFromFilename(name), sourceFile: name, _nomOriginal: _originalName || name, lots: {},
        meta: { detectedType: 'unknown', overallConfidence: 0, userValidated: false, error: String(e) },
      });
    }
  }
  return repartirVariantes(
    parFichier,
    r => Object.entries(r.lots || {}).map(([n, lot]) => [n, Number(n) || null, lot]),
    (cible, n, lot) => {
      const prev = cible.lots[n];
      // Même lot, même offre, plusieurs fichiers (doublon, ou chiffrage en repli) : le plus rempli
      if (!prev || (lot.meta.stats?.filled || 0) > (prev.meta?.stats?.filled || 0)) cible.lots[n] = lot;
    },
    null,
    () => ({ lots: {} }),
  );
}

/** Annexes de chiffrage lues sur un dossier brut (mêmes règles que les bordereaux de prix). */
export async function processChiffrageFolder(rootHandle, marcheId, onProgress = () => {}) {
  const files = await listXlsxInSubdir(rootHandle, 'Chiffrage');
  const parFichier = [];
  for (let i = 0; i < files.length; i++) {
    const { name, handle, _originalName } = files[i];
    onProgress(`${i + 1}/${files.length} — ${name}`);
    try { const std = await processBpuFile(handle, name, marcheId); std._nomOriginal = _originalName || name; parFichier.push(std); } catch { /* fichier illisible */ }
  }
  return repartirVariantes(
    parFichier,
    r => Object.entries(r.lots || {}).map(([n, lot]) => [n, Number(n) || null, lot]),
    (cible, n, lot) => { const prev = cible.lots[n]; if (!prev || (lot.meta.stats?.filled || 0) > (prev.meta?.stats?.filled || 0)) cible.lots[n] = lot; },
    null,
    () => ({ lots: {} }),
  );
}

// Re-exports pour faciliter l'import (placeholder)
// ─── Pipeline questionnaires (QT, RSE) ────────────────────────────────────────

import { mapQuestionnaireHeaders, applyQuestionnaireMapping } from './mappers/questionnaireMapper.js';
import { sheetToMatrix, dropEmptyRows, trimEmptyCols, isEmpty } from './normalize.js';

/**
 * Fallback robuste pour les questionnaires CCTP "Annexe technique" qui n'ont
 * pas de header reconnaissable. Stratégie : parcourir la matrice, identifier
 * les paires (question, réponse) en se basant sur la structure visuelle.
 *
 * Heuristique :
 *  - Une "question" est une cellule texte de longueur 5..400 char dans la 1re
 *    colonne textuelle d'une ligne, qui n'est pas un titre de section seul.
 *  - La "réponse" est la cellule textuelle suivante (à droite) sur la même
 *    ligne, ou la première cellule non-vide de la ligne suivante si vide.
 *  - On ignore les rangées entièrement vides et les titres de section
 *    (cellule unique en majuscules sur une ligne).
 */
const HEADER_LABEL_RE = /^(question|exigence|r[eé]ponse(\s+candidat|\s+fournisseur|\s+soumissionnaire)?|commentaire|observation|theme|th[eè]me|crit[eè]re|intitul[eé]|item|conformit[eé]|oui\s*\/\s*non)$/i;

function isLikelyQuestion(s) {
  if (!s) return false;
  if (s.length < 5 || s.length > 300) return false;
  // Doit contenir des lettres
  if (!/[a-zà-ÿ]/i.test(s)) return false;
  // Rejette les paragraphes (plusieurs phrases)
  const sentenceBreaks = (s.match(/\.\s+[A-ZÀ-Ý]/g) || []).length;
  if (sentenceBreaks >= 2) return false;
  return true;
}

function isSectionTitle(s) {
  if (!s) return false;
  if (s.length > 80) return false;
  // Pas de "?" ni ":" ni longue ponctuation = probablement un titre
  if (/[?:]/.test(s)) return false;
  // ALL CAPS court
  if (s.length < 60 && s === s.toUpperCase() && /[A-ZÀ-Ý]/.test(s)) return true;
  // Court & peu de mots
  const words = s.split(/\s+/);
  if (words.length <= 5 && s.length < 60) return true;
  return false;
}

function extractQuestionsHeuristic(ws) {
  const matrix = trimEmptyCols(dropEmptyRows(sheetToMatrix(ws)));
  if (!matrix.length) return { items: [], stats: { total: 0, answered: 0, empty: 0 } };

  // Score chaque colonne : nombre de cellules "question-like" (texte court, mono-phrase)
  const colStats = {};
  for (const row of matrix) {
    for (let c = 0; c < row.length; c++) {
      if (isEmpty(row[c])) continue;
      const v = String(row[c]).trim();
      if (!/[a-zà-ÿ]/i.test(v)) continue;
      if (!colStats[c]) colStats[c] = { qLike: 0, total: 0, lenSum: 0 };
      colStats[c].total++;
      colStats[c].lenSum += v.length;
      if (isLikelyQuestion(v)) colStats[c].qLike++;
    }
  }
  const candidates = Object.entries(colStats)
    .map(([c, s]) => ({ c: parseInt(c, 10), ...s, avgLen: s.lenSum / s.total }))
    .filter(s => s.qLike >= 3);
  if (!candidates.length) return { items: [], stats: { total: 0, answered: 0, empty: 0 } };
  // Préfère colonne avec beaucoup de questions ET avgLen modérée (pas un champ paragraphe)
  candidates.sort((a, b) => (b.qLike - b.avgLen / 50) - (a.qLike - a.avgLen / 50));
  const qCol = candidates[0].c;

  let theme = '';
  const items = [];
  for (let r = 0; r < matrix.length; r++) {
    const row = matrix[r];
    const qCell = row[qCol];
    if (isEmpty(qCell)) continue;
    const qText = String(qCell).trim();
    if (qText.length < 5) continue;
    if (HEADER_LABEL_RE.test(qText)) continue;

    const otherFilled = row.some((c, ci) => ci !== qCol && !isEmpty(c));

    // Titre de section : seule cellule remplie + court
    if (!otherFilled && isSectionTitle(qText)) {
      theme = qText;
      continue;
    }

    // Rejette paragraphes / réponses mal détectées
    if (!isLikelyQuestion(qText)) continue;

    // Cherche la réponse : première cellule non-vide à droite de qCol qui n'est pas identique
    let aText = '';
    for (let c = qCol + 1; c < row.length; c++) {
      if (isEmpty(row[c])) continue;
      const v = String(row[c]).trim();
      // Skip si c'est la même cellule (artefact unmerge)
      if (normStr(v) === normStr(qText)) continue;
      // Skip si c'est un label d'en-tête
      if (HEADER_LABEL_RE.test(v)) continue;
      aText = v;
      break;
    }
    items.push({ question: qText, reponse: aText, detail: '', theme, documentation: '' });
  }

  const answered = items.filter(it => it.reponse).length;
  return {
    items,
    stats: { total: items.length, answered, empty: items.length - answered },
  };
}

/**
 * Extracteur dédié au template Unicancer "Annexe 1 CCTP — questionnaire technique".
 * Structure attendue :
 *  - Feuilles nommées "QT LOT N" (parfois mono-feuille pour fichiers découpés)
 *  - Header en ligne 9 ou 10 (parfois autre) contenant "réponse candidat" qq part
 *  - Col A = question / titre de section, dernière col "réponse..." = réponse
 *  - Col "détail" (si présente) = aide, à ignorer
 *  - Lignes-section : col A remplie, col réponse vide, texte court
 *  - Bruit possible avant le header (coordonnées société, mentions custom)
 *  - Cellules réponses parfois fusionnées sur plusieurs questions (déjà géré par unmerge())
 */
function extractUnicancerQt(ws) {
  const matrix = trimEmptyCols(dropEmptyRows(sheetToMatrix(ws)));
  if (matrix.length < 3) return null;

  // 1. Trouve le header : ligne dans les 15 premières contenant "reponse" + col A non vide
  let headerIdx = -1;
  let aCol = -1;
  let qCol = -1;
  const lookAhead = Math.min(15, matrix.length);
  for (let r = 0; r < lookAhead; r++) {
    const row = matrix[r];
    if (!row || row.length < 2) continue;
    let foundA = -1;
    for (let c = 0; c < row.length; c++) {
      if (isEmpty(row[c])) continue;
      const cell = normStr(row[c]);
      // Strict : doit ressembler à un libellé de colonne réponse (et pas une mention type "Réponse AO UNICANCER")
      if (/^reponse(\s+(candidat|fournisseur|soumissionnaire))?$/.test(cell)) foundA = c;
    }
    if (foundA < 0) continue;
    // qCol = première colonne non-vide à gauche de aCol
    let foundQ = -1;
    for (let c = 0; c < foundA; c++) {
      if (!isEmpty(row[c])) { foundQ = c; break; }
    }
    if (foundQ < 0) continue;
    headerIdx = r;
    qCol = foundQ;
    aCol = foundA;
    break;
  }
  if (headerIdx < 0) return null;

  // 2bis. Si la colonne "réponse candidat" détectée est vide en data,
  // fallback : cherche une autre colonne à droite de qCol qui contient effectivement des réponses (cas CAMO LOT 2/3 où le label est en C mais les réponses sont en B).
  {
    let answersInACol = 0;
    for (let r = headerIdx + 1; r < Math.min(matrix.length, headerIdx + 40); r++) {
      if (!isEmpty(matrix[r]?.[aCol])) answersInACol++;
    }
    if (answersInACol === 0) {
      // Cherche une colonne entre qCol+1 et aCol-1 qui a des données
      for (let c = qCol + 1; c < aCol; c++) {
        let cnt = 0;
        for (let r = headerIdx + 1; r < Math.min(matrix.length, headerIdx + 40); r++) {
          if (!isEmpty(matrix[r]?.[c])) cnt++;
        }
        if (cnt >= 3) { aCol = c; break; }
      }
    }
  }

  // 2. Borne basse : dernière ligne avec col A non vide (max +60)
  let lastRow = headerIdx;
  for (let r = headerIdx + 1; r < Math.min(matrix.length, headerIdx + 80); r++) {
    if (!isEmpty(matrix[r]?.[qCol])) lastRow = r;
  }

  // 3. Parcours
  let theme = '';
  const items = [];
  for (let r = headerIdx + 1; r <= lastRow; r++) {
    const row = matrix[r] || [];
    const qCell = row[qCol];
    if (isEmpty(qCell)) continue;
    const qText = String(qCell).trim();
    if (qText.length < 3) continue;
    if (HEADER_LABEL_RE.test(qText)) continue;

    const aCell = row[aCol];
    const aText = isEmpty(aCell) ? '' : String(aCell).trim();
    // Filtre label "réponse candidat" leaké
    const aClean = HEADER_LABEL_RE.test(aText) || normStr(aText) === normStr(qText) ? '' : aText;

    // Détection section : pas de réponse + texte court/sans ponctuation interrogative
    if (!aClean && isSectionTitle(qText)) {
      theme = qText;
      continue;
    }
    // Bruit (titre QUESTIONNAIRE TECHNIQUE LOT N — déjà au-dessus du header normalement)
    if (/^questionnaire technique/i.test(qText)) continue;

    items.push({ question: qText, reponse: aClean, detail: '', theme, documentation: '' });
  }

  if (items.length < 2) return null;
  const answered = items.filter(it => it.reponse).length;
  return {
    items,
    stats: { total: items.length, answered, empty: items.length - answered },
  };
}

/**
 * Questionnaire RSE (trame Unicancer et trames simples « Thème / Question / Réponse »).
 * La colonne de réponse est celle intitulée « Réponse (du candidat) » ; la question est
 * dans la colonne juste à gauche, le thème dans celle d'avant. L'en-tête peut se répéter
 * à chaque rubrique (« 1 - Rapport RSE | | Réponse du Candidat | Documentation »).
 */
function extractUnicancerRse(ws) {
  const matrix = sheetToMatrix(ws);
  const RX_REP = /^reponses?(\s+(du|de la|des))?(\s+(candidats?|fournisseurs?|soumissionnaires?))?$/;
  let aCol = -1, docCol = -1, headerIdx = -1;
  for (let r = 0; r < Math.min(30, matrix.length) && headerIdx < 0; r++) {
    const row = matrix[r] || [];
    for (let c = 1; c < row.length; c++) {
      if (!isEmpty(row[c]) && RX_REP.test(normStr(row[c]))) { headerIdx = r; aCol = c; break; }
    }
    if (headerIdx >= 0) docCol = row.findIndex((v, c) => c > aCol && /documentation|justificatif|preuve|commentaire/.test(normStr(v || '')));
  }
  const titre = v => String(v).trim();
  if (headerIdx < 0) {
    // Trame sans en-tête « Réponse » (ex. annexe 6 PPE033) : question | consigne au candidat | réponse
    const nbQ = {};
    for (const row of matrix) (row || []).forEach((v, c) => { if (!isEmpty(v) && /\?\s*$/.test(titre(v))) nbQ[c] = (nbQ[c] || 0) + 1; });
    const best = Object.entries(nbQ).sort((a, b) => b[1] - a[1])[0];
    if (!best || best[1] < 3) return null;
    const q = parseInt(best[0], 10);
    const nbConsignes = matrix.filter(r => /^(le candidat|o\/n|oui\/non|precision|a preciser|si oui)/.test(normStr((r || [])[q + 1] || ''))).length;
    const a = nbConsignes >= 3 ? q + 2 : q + 1;
    let th = '';
    const its = [];
    for (const row of matrix) {
      if (!row || isEmpty(row[q])) continue;
      const question = titre(row[q]);
      const seule = row.every((v, c) => c === q || isEmpty(v));
      if (seule && !/\?\s*$/.test(question)) { if (question.length < 80 && !/^(annexe|fournisseur|marche|communs?)\b/.test(normStr(question))) th = question; continue; }
      if (question.length < 5) continue;
      its.push({ question, reponse: isEmpty(row[a]) ? '' : titre(row[a]), detail: '', theme: th, documentation: '' });
    }
    if (its.length < 2) return null;
    const rep = its.filter(it => it.reponse).length;
    return { items: its, stats: { total: its.length, answered: rep, empty: its.length - rep } };
  }
  const qCol = aCol - 1, tCol = aCol - 2;
  let theme = tCol >= 0 && !isEmpty(matrix[headerIdx][tCol]) && !HEADER_LABEL_RE.test(titre(matrix[headerIdx][tCol])) ? titre(matrix[headerIdx][tCol]) : '';
  const items = [];
  for (let r = headerIdx + 1; r < matrix.length; r++) {
    const row = matrix[r] || [];
    // En-tête répété = nouvelle rubrique
    if (!isEmpty(row[aCol]) && RX_REP.test(normStr(row[aCol]))) {
      if (tCol >= 0 && !isEmpty(row[tCol])) theme = titre(row[tCol]); else if (!isEmpty(row[qCol])) theme = titre(row[qCol]);
      continue;
    }
    let question = !isEmpty(row[qCol]) ? titre(row[qCol]) : '';
    const sousTheme = tCol >= 0 && !isEmpty(row[tCol]) ? titre(row[tCol]) : '';
    if (!question && sousTheme && !isEmpty(row[aCol])) question = sousTheme; // question portée par la colonne thème
    if (question.length < 3 || HEADER_LABEL_RE.test(question)) continue;
    const reponse = isEmpty(row[aCol]) ? '' : titre(row[aCol]);
    items.push({
      question, reponse, detail: '',
      theme: theme && sousTheme && sousTheme !== question ? `${theme} — ${sousTheme}` : (theme || (sousTheme !== question ? sousTheme : '')),
      documentation: docCol >= 0 && !isEmpty(row[docCol]) ? titre(row[docCol]) : '',
    });
  }
  if (items.length < 2) return null;
  const answered = items.filter(it => it.reponse).length;
  return { items, stats: { total: items.length, answered, empty: items.length - answered } };
}

/**
 * Lecture structurelle d'une feuille de questionnaire technique (modèle Unicancer et ses dérivés).
 * La colonne des questions est la première colonne de texte de la feuille ; tout ce qui est à sa droite
 * est la réponse du candidat (une cellule, ou plusieurs quand la feuille est un tableau par profil ou
 * par produit). Titres du document, consignes et lignes d'en-tête de tableau sont écartés ici ;
 * les titres de rubrique (lignes sans aucune réponse) le sont ensuite, en comparant les candidats.
 * @returns {{items, stats}|null}
 */
function extractQtStructure(ws) {
  if (!ws || !ws['!ref']) return null;
  const R = XLSX.utils.decode_range(ws['!ref']);
  const txt = v => String(v ?? '').replace(/\s+/g, ' ').trim();
  const cell = (r, c) => ws[XLSX.utils.encode_cell({ r, c })];
  // Fond coloré d'une cellule : dans le modèle Unicancer, titres et en-têtes sont sur fond de couleur, les questions sur fond blanc
  // Signature du fond : '' (blanc), code couleur, ou 'theme' (couleur du thème du classeur)
  const colore = c => { const st = c && c.s; if (!st || !st.patternType || st.patternType === 'none') return ''; const rgb = String(st.fgColor?.rgb || '').toUpperCase(); return rgb === 'FFFFFF' || rgb === 'FFFFFFFF' ? '' : (rgb || 'theme'); };
  const lignes = [];
  for (let r = R.s.r; r <= Math.min(R.e.r, R.s.r + 1500); r++) {
    const cs = [];
    for (let c = R.s.c; c <= Math.min(R.e.c, R.s.c + 40); c++) { const x = cell(r, c); const t = x ? txt(x.w ?? x.v) : ''; if (t) cs.push({ c, t, fond: colore(x) }); }
    lignes.push(cs);
  }
  // Colonne des questions : celle où commence le plus grand nombre de lignes
  const debut = {};
  for (const cs of lignes) if (cs.length) debut[cs[0].c] = (debut[cs[0].c] || 0) + 1;
  const tri = Object.entries(debut).sort((a, b) => b[1] - a[1]);
  if (!tri.length) return null;
  const qc = +tri[0][0];
  const cellsQ = lignes.map(cs => cs.find(x => x.c === qc)).filter(Boolean);
  // Fond habituel d'une question : le plus fréquent parmi les lignes qui portent une réponse. Les titres
  // et en-têtes ont un autre fond. Le signal n'est utilisable que si la feuille mêle au moins deux fonds.
  const parFond = {};
  for (const cs of lignes) { const cq0 = cs.find(x => x.c === qc); if (cq0 && cs.some(x => x.c > qc && x.t !== cq0.t)) parFond[cq0.fond] = (parFond[cq0.fond] || 0) + 1; }
  const fondQuestion = (Object.entries(parFond).sort((a, b) => b[1] - a[1])[0] || [''])[0];
  const signal = cellsQ.some(x => x.fond !== fondQuestion) && cellsQ.filter(x => x.fond === fondQuestion).length >= 3;
  const PREAMBULE = /^(?:questionnaire\b|lot\s*\d+\s*:|march[ée]\b|le candidat (?:rajoute|duplique|peut ajouter|se conforme|joint|renseigne|compl[èe]te)|candidat\s*:|type d'offre\s*:)/i;
  const items = []; let theme = '', entetes = null, precedentVide = true, dernierTitre = true, enTeteQ = '';
  for (const cs of lignes) {
    const cq = cs.find(x => x.c === qc); const q = cq ? cq.t : '';
    // Cellules à droite de la question ; une valeur identique à la question est une cellule fusionnée recopiée
    const autres = cs.filter(x => x.c > qc && x.t !== q);
    if (!q && !autres.length) { precedentVide = true; continue; }
    if (!q) { // ligne de continuation : complète la réponse précédente
      if (items.length && !precedentVide && !dernierTitre) items[items.length - 1].reponse = [items[items.length - 1].reponse, autres.map(x => x.t).join(' | ')].filter(Boolean).join(' / ');
      continue;
    }
    precedentVide = false;
    if (PREAMBULE.test(q)) continue;
    const estEnTete = autres.some(x => /^r[ée]ponses? (?:du|des) candidats?/i.test(x.t));
    const intitules = autres.length >= 2 && autres.every(x => x.t.length <= 40 && !/^(?:oui|non|n\/?a|non applicable|inclus|néant|-)$/i.test(x.t));
    if (estEnTete) { entetes = null; theme = q.replace(/^\d+\s*[-–.]\s*/, '') || theme; dernierTitre = true; continue; }
    // Fond coloré : titre, sauf si le candidat y a écrit une vraie réponse (certaines questions du modèle sont sur fond coloré)
    const sansObjet = autres.every(x => /^(?:n\/?a|n\.a\.?|non applicable|sans objet|néant|-|x)$/i.test(x.t));
    // Ligne d'intitulés de colonnes : ses cellules de droite ont le même fond coloré que la première
    const enTeteColore = autres.length >= 2 && autres.every(x => x.fond && x.fond === cq.fond);
    const titreColore = cq.fond !== fondQuestion && (!autres.length || sansObjet || enTeteColore || (intitules && autres.length >= 2));
    if (signal ? titreColore : (!autres.length ? false : (intitules && !/\d/.test(autres.map(x => x.t).join('')) && (dernierTitre || /^(?:formation|profil|public|cat[ée]gorie)/i.test(q))))) {
      // Titre de rubrique, ou ligne d'intitulés de colonnes d'un tableau (« Formation initiale | Manipulateurs | Médecins »)
      entetes = (intitules || (signal && enTeteColore)) ? Object.fromEntries(autres.map(x => [x.c, x.t])) : null;
      if (entetes && !enTeteQ) enTeteQ = q;
      theme = q; dernierTitre = true; continue;
    }
    const reponse = entetes && autres.length > 1
      ? autres.map(x => (entetes[x.c] ? entetes[x.c] + ' : ' : '') + x.t).join(' | ')
      : autres.map(x => x.t).join(' | ');
    // Sans signal de couleur, une ligne sans réponse peut être un titre : tranché ensuite en comparant les candidats
    const item = { question: q, reponse, detail: '', theme, documentation: '', _titre: !signal && !autres.length, _sur: signal };
    if (item._titre) { theme = q.length <= 90 ? q : theme; entetes = null; }
    dernierTitre = item._titre;
    items.push(item);
  }
  if (items.filter(it => !it._titre).length < 3) return null;
  const rep = items.filter(it => it.reponse).length;
  return { items, stats: { total: items.length, answered: rep, empty: items.length - rep }, enTeteQ };
}

/**
 * Écarte les titres de rubrique d'un ensemble de questionnaires techniques : une ligne à laquelle aucun
 * candidat du lot n'a répondu est un titre, pas une question. Pour un candidat seul sur son lot, une
 * ligne sans réponse n'est gardée comme question que si elle se termine par « ? » ou « : ».
 */
function elaguerTitres(results) {
  const cle = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const feuille = sec => String(sec.sheetSource || '').replace(/\s*\(?\d+\)?$/, '').trim().toLowerCase();
  const vu = new Map(); // lot|feuille|question → { fournisseurs, repondu }
  for (const r of results) for (const sec of Object.values(r.sections || {})) for (const it of sec.items || []) {
    const k = (sec.lotNum ?? 0) + '|' + feuille(sec) + '|' + cle(it.question);
    if (!vu.has(k)) vu.set(k, { f: new Set(), rep: 0 });
    const e = vu.get(k); e.f.add(r.fournisseurBase || r.fournisseur); if (String(it.reponse || '').trim()) e.rep++;
  }
  // Tableau libre : feuille où le candidat liste ses propres éléments (consommables captifs, algorithmes…).
  // Ses lignes ne sont pas des questions : d'un candidat à l'autre, presque aucune n'est commune.
  const groupes = new Map();
  for (const r of results) for (const sec of Object.values(r.sections || {})) {
    const g = (sec.lotNum ?? 0) + '|' + feuille(sec);
    if (!groupes.has(g)) groupes.set(g, []);
    groupes.get(g).push({ r, sec });
  }
  for (const membres of groupes.values()) {
    const fournisseurs = new Set(membres.map(x => x.r.fournisseurBase || x.r.fournisseur));
    const g0 = (membres[0].sec.lotNum ?? 0) + '|' + feuille(membres[0].sec);
    let libre;
    if (fournisseurs.size >= 2) {
      const cles = [...vu.entries()].filter(([k]) => k.startsWith(g0 + '|'));
      libre = cles.length >= 5 && cles.filter(([, e]) => e.f.size >= 2).length / cles.length < 0.25;
    } else {
      libre = membres.some(x => /^(?:d[ée]signation|r[ée]f[ée]rence|type de|nom\b|libell[ée]|article)/i.test(x.sec.enTeteTableau || ''));
    }
    if (libre) for (const x of membres) x.sec.tableauLibre = true;
  }
  for (const r of results) for (const [k0, sec] of Object.entries(r.sections || {})) {
    if (sec.tableauLibre) { sec.items = (sec.items || []).map(({ _titre, _sur, ...it }) => it); const n = sec.items.length; sec.stats = { total: n, answered: n, empty: 0 }; continue; }
    sec.items = (sec.items || []).filter(it => {
      if (String(it.reponse || '').trim() || it._sur) return true; // « _sur » : question identifiée par sa mise en forme
      const e = vu.get((sec.lotNum ?? 0) + '|' + feuille(sec) + '|' + cle(it.question));
      if (e && e.rep > 0) return true;                               // un autre candidat y a répondu : vraie question, restée sans réponse ici
      if (e && e.f.size >= 2) return false;                          // personne n'y répond : titre de rubrique
      return /[?:]\s*$/.test(String(it.question || ''));            // candidat seul sur le lot : indice typographique
    }).map(({ _titre, _sur, ...it }) => it);
    const rep = sec.items.filter(it => String(it.reponse || '').trim()).length;
    sec.stats = { total: sec.items.length, answered: rep, empty: sec.items.length - rep };
    if (!sec.items.length) delete r.sections[k0];
  }
  return results;
}

/**
 * Traite un fichier questionnaire (QT ou RSE).
 * @param {string} docType - 'QT' | 'RSE'
 * @returns {Promise<{fournisseur, sourceFile, sections, meta}>}
 */
export async function processQuestionnaireFile(fileHandle, filename, docType, marcheId, { lotDossier = null } = {}) {
  const wb = await readWorkbook(fileHandle, docType === 'QT' ? { cellStyles: true } : {});
  // Lot écrit en tête d'une feuille (« Lot 12 : Système de gestion d'images ») : vaut pour tout le classeur
  let lotEnTete = null;
  if (docType === 'QT') {
    for (const sn of wb.SheetNames) {
      const debut = sheetToMatrix(wb.Sheets[sn]).slice(0, 16);
      const c = debut.flat().find(v => typeof v === 'string' && /^\s*lot\s*(?:n[°o]\s*)?\d{1,2}\s*(?:[:\-–—]|$)/i.test(v));
      if (c) { lotEnTete = parseInt(c.match(/\d+/)[0], 10); break; }
    }
  }
  const fournisseur = fournisseurFromFilename(filename);
  const sections = {};
  let totalConf = 0, sheetCount = 0;

  // Si le nom du fichier indique un lot précis (ex: "QT_Lot1_..."), on ne lit que ce lot
  const fileLotMatch = filename.match(/lot\s*(\d+)/i);
  const fileLotNum = fileLotMatch ? parseInt(fileLotMatch[1], 10) : null;

  // Feuilles « Lot N » s'il y en a (réponses par lot) ; sinon toutes les feuilles :
  // un questionnaire RSE tient en général sur une feuille unique sans numéro de lot.
  const feuillesLot = wb.SheetNames.filter(n => /lot\s*\d+/i.test(n));
  for (const sheetName of (feuillesLot.length ? feuillesLot : wb.SheetNames)) {
    // Si le fichier cible un lot précis, ignorer les feuilles des autres lots
    const sheetLotMatch = sheetName.match(/lot\s*(\d+)/i);
    if (fileLotNum && sheetLotMatch && parseInt(sheetLotMatch[1], 10) !== fileLotNum) continue;
    const ws = wb.Sheets[sheetName];
    const { headers, dataRows, headerRowIdx } = normalizeSheet(ws);

    let items = [], stats = { total: 0, answered: 0, empty: 0 }, confidence = 0, enTeteTableau = '';

    // 1. Questionnaire technique : lecture structurelle (colonne des questions, réponses à droite)
    if (docType === 'QT') {
      // D'abord le questionnaire à colonnes nommées (« Thème | Question | Réponse »), puis le modèle à rubriques colorées
      let u = extractUnicancerQt(ws);
      // Tableau à colonnes nommées : une colonne « Question » (ou « Exigence ») et une colonne « Réponse » distinctes
      if (!u && headerRowIdx >= 0 && headers.some(h => /question|exigence|intitul/.test(String(h || ''))) && headers.some(h => /reponse/.test(String(h || '')))) {
        const m = mapQuestionnaireHeaders(headers);
        if (m.confidence > 0 && 'question' in m.mapping && 'reponse' in m.mapping) {
          const r = applyQuestionnaireMapping(dataRows, m.mapping);
          if (r.items.length) u = { items: r.items, stats: r.stats };
        }
      }
      if (!u) u = extractQtStructure(ws);
      if (u) { items = u.items; stats = u.stats; confidence = 0.95; enTeteTableau = u.enTeteQ || ''; }
    }
    if (docType === 'RSE') {
      const u = extractUnicancerRse(ws);
      if (u) { items = u.items; stats = u.stats; confidence = 0.9; }
    }
    // 2. Mapping par headers génériques
    if (!items.length && headerRowIdx >= 0 && headers.length) {
      const m = mapQuestionnaireHeaders(headers);
      if (m.confidence > 0) {
        const r = applyQuestionnaireMapping(dataRows, m.mapping);
        if (r.items.length) {
          items = r.items; stats = r.stats; confidence = m.confidence;
        }
      }
    }
    // 3. Fallback heuristique : scan brut de la matrice
    if (!items.length) {
      const r = extractQuestionsHeuristic(ws);
      if (r.items.length) {
        items = r.items; stats = r.stats; confidence = 0.4;
      }
    }
    if (!items.length) continue;
    // Lignes de mise en page du classeur prises pour des questions : titre du document, rappel du lot,
    // consignes au candidat, ligne d'en-tête du tableau (« 1 - Généralités | Réponse du Candidat »).
    {
      const avant = items.length;
      const enTete = items.some(it => /^r[ée]ponses? (?:du|des) candidats?$/i.test(String(it.reponse || '').trim()));
      items = items.filter(it => {
        const q = String(it.question || '').trim(), rp = String(it.reponse || '').trim();
        if (/^r[ée]ponses? (?:du|des) candidats?$/i.test(rp)) return false;
        if (/^questionnaire\b/i.test(q) && !rp) return false;
        if (/^lot\s*\d+\s*:/i.test(q) && !rp) return false;
        if (/^le candidat (?:rajoute|duplique|peut ajouter|se conforme|joint|renseigne|compl[èe]te)/i.test(q)) return false;
        if (/^(?:n° ?lot|d[ée]signation de l'offre)\s*:?$/i.test(q)) return false;
        // Bloc de signature en bas de feuille : « Fait à Courbevoie, le 05/03/2025 », « Signature et cachet »
        if (/^fait\s+(?:a|à)\s.{0,60}\ble\b/i.test(q) || /^(?:signature|cachet)(?:\s|$|\s*(?:et|du|de))/i.test(q)) return false;
        return true;
      });
      if (items.length !== avant) {
        const rep = it => String(it.reponse || '').trim() !== '';
        stats = { total: items.length, answered: items.filter(rep).length, empty: items.filter(it => !rep(it)).length };
      }
      // La ligne d'en-tête « Réponse du Candidat » a été trouvée : le tableau est bien celui du modèle Unicancer
      if (enTete) confidence = Math.max(confidence, 0.9);
    }
    if (!items.length) continue;
    // Si aucune réponse remplie pour ce lot → fournisseur non positionné, on l'ignore
    if (stats.answered === 0) continue;

    // Détecte un éventuel numéro de lot dans le nom de feuille
    const lotMatch = sheetName.match(/lot\s*(\d+)/i);
    // Questionnaire technique remis en un fichier par lot (« QTL_Lot10_… », « PPE047_L13_… ») dont les
    // feuilles sont des chapitres : le lot vient du nom du fichier, et chaque chapitre reste distinct par lot.
    const lotFichier = !lotMatch && docType === 'QT'
      // Dans l'ordre : nom du fichier, lot écrit dans la feuille, dossier « Lot N » qui contient le fichier
      ? (fileLotNum || parseInt((filename.match(/(?:^|[\s_\-])L0?(\d{1,2})(?=[\s_\-.])/) || [])[1] || '0', 10) || lotEnTete || lotDossier || null)
      : null;
    const sectionKey = lotMatch ? `lot${lotMatch[1]}` : (lotFichier ? `lot${lotFichier} · ${sheetName}` : sheetName);

    sections[sectionKey] = {
      sheetSource: sheetName,
      lotNum: lotMatch ? parseInt(lotMatch[1], 10) : lotFichier,
      items,
      stats,
      mappingConfidence: confidence,
      enTeteTableau,
    };
    totalConf += confidence;
    sheetCount++;
  }

  return {
    fournisseur,
    sourceFile: filename,
    docType,
    sections,
    meta: {
      overallConfidence: sheetCount > 0 ? totalConf / sheetCount : 0,
      totalSections: sheetCount,
    },
  };
}

export async function processQuestionnaireFolder(rootHandle, subdirName, docType, marcheId, onProgress = () => {}) {
  const files = await listXlsxInSubdir(rootHandle, subdirName);
  if (!files.length) throw new Error(`Aucun fichier ${subdirName} détecté. Vérifiez que les fichiers contiennent "${subdirName}" ou "questionnaire technique" dans leur nom.`);

  const results = [];
  for (let i = 0; i < files.length; i++) {
    const { name, handle } = files[i];
    onProgress(`${i + 1}/${files.length} — ${name}`);
    try {
      const r = await processQuestionnaireFile(handle, name, docType, marcheId, { lotDossier: files[i]._lotDossier ?? null });
      r._nomOriginal = files[i]._originalName || name;
      results.push(r);
    } catch (e) {
      results.push({
        fournisseur: fournisseurFromFilename(name),
        sourceFile: name, docType, sections: {},
        meta: { overallConfidence: 0, error: String(e) },
      });
    }
  }
  // Candidats sans questionnaire au modèle Unicancer : leur réponse technique remise sous une autre forme
  // (« Synthèse technique », « Réponse technique »…) est lue au mieux et signalée « hors modèle ».
  if (docType === 'QT') {
    const avecModele = new Set(results.filter(r => Object.keys(r.sections || {}).length).map(r => (r.fournisseur || '').toLowerCase().trim()));
    let autres = [];
    try { autres = await listXlsxInSubdir(rootHandle, 'Autres'); } catch { /* aucun autre classeur */ }
    for (const f of autres) {
      const nom = f._originalName || f.name;
      if (!/synth.{1,8}se.{0,4}technique|r[eé]ponse.{0,4}technique|offre.{0,4}technique|caract[eé]ristiques?.{0,4}techniques?|sp[eé]cifications?.{0,4}techniques?/i.test(nom)) continue;
      if (avecModele.has(fournisseurFromFilename(f.name).toLowerCase().trim())) continue;
      try {
        const r = await processQuestionnaireFile(f.handle, f.name, docType, marcheId, { lotDossier: f._lotDossier ?? null });
        if (!Object.keys(r.sections).length) continue;
        r._nomOriginal = nom; r.horsModele = true;
        for (const sec of Object.values(r.sections)) sec.horsModele = true;
        results.push(r);
      } catch { /* classeur illisible */ }
    }
  }
  if (docType === 'QT') elaguerTitres(results);
  // Plusieurs fichiers pour un même fournisseur : les sections sont fusionnées (la plus répondue gagne),
  // sauf quand deux fichiers répondent au même lot : ce sont alors une offre de base et ses variantes.
  return repartirVariantes(
    results,
    r => Object.entries(r.sections || {}).map(([k, sec]) => [k, docType === 'QT' ? (sec.lotNum ?? null) : null, sec]),
    (cible, k, sec) => {
      const prev = cible.sections[k];
      if (!prev || (sec.stats?.answered || 0) > (prev.stats?.answered || 0)) cible.sections[k] = sec;
    },
    null,
    () => ({ sections: {} }),
  );
}

export { elaguerTitres };
export { mapQuestionnaireHeaders, applyQuestionnaireMapping } from './mappers/questionnaireMapper.js';
export { mapBpuHeaders, applyBpuMapping } from './mappers/bpuMapper.js';
export { normalizeSheet } from './normalize.js';
export { detectDocType, readWorkbook } from './ingest.js';
export { saveMapping, loadMapping, deleteMapping, listMappings } from './mappingStore.js';
export { BPU_TARGET_FIELDS, BPU_REQUIRED_FIELDS } from './schemas.js';
