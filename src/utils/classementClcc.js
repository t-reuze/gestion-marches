/**
 * classementClcc.js
 * Classement des pièces d'un marché dans l'organisation du SharePoint
 * « Marchés attribués » des CLCC.
 *
 * Reprend le processus actuel :
 *   1. l'acheteur dépose et classe les offres sur le serveur ;
 *   2. l'assistante de direction reclasse les pièces (mandat, note de cadrage,
 *      contrats signés par titulaire, avenants, pièces de marché) ;
 *   3. les dossiers classés sont copiés dans le SharePoint de chaque centre :
 *      <CLCC> / <Famille> / <CODE_Marché> / <Rubrique> / <FOURNISSEUR> / fichier
 *
 * Module sans dépendance : utilisé par le SaaS (navigateur) et par
 * scripts/classement-clcc.mjs (Node), chacun avec son adaptateur de fichiers.
 */

// ─── Normalisation des noms (même logique que l'outil copie-clcc.ps1) ─────────

import { planDepuisChemins, normaliserChemin } from './normaliserOffres.js';

export const norm = s => String(s || '')
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase()
  .replace(/&/g, ' et ')
  .replace(/[_\-'’.,()]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

/** Nom de dossier sans sa numérotation de tête : « 01 - Mandat » → « mandat ». */
export const normFolder = s => norm(String(s || '').trim().replace(/^\d+\s*[-–_.]*\s*/, ''));

/** Comparaison compacte pour les fournisseurs : « Vision RT » = « VISION_RT » = « VisionRT ». */
export const compact = s => norm(s).replace(/\s+(ok|signe|signes)$/, '').replace(/\s/g, '');

/** Code marché en tête de nom : « PPE033_Radiothérapie… » → PPE033. */
export const codePrefix = s => {
  const m = String(s || '').match(/^([A-Za-z]{1,6})\s*(\d{1,5})/);
  return m ? m[1].toUpperCase() + m[2] : null;
};

// ─── Modèle du SharePoint ─────────────────────────────────────────────────────

export const FAMILLES = ['Investissements', 'Logistique', 'R&D'];

export const RUBRIQUES = [
  { id: 'pieces',       label: 'Offre — pièces remises par le fournisseur',           parFournisseur: true },
  { id: 'contrats',     label: 'Contrats signés',                                     parFournisseur: true },
  { id: 'notification', label: 'Notification — courrier, mail, preuve de signature',  parFournisseur: true, communPossible: true },
  { id: 'avenants',     label: 'Avenants & offres promo',                             parFournisseur: true },
  { id: 'mandat',       label: 'Mandat' },
  { id: 'cadrage',      label: 'Note de cadrage & préconisations' },
  { id: 'ignore',       label: 'Ne pas diffuser' },
];

/**
 * Structure du dossier de marché dans le SharePoint.
 * - harmonise  : structure cible commune à tous les marchés (offre, notification, avenants)
 * - historique : dossiers relevés sur les marchés déjà publiés
 * Une rubrique absente d'un modèle n'est pas diffusée (« hors structure »).
 */
export const MODELES = {
  harmonise: {
    label: 'Offre / Notification / Avenants (structure harmonisée)',
    dossiers: {
      pieces:       { dossier: 'Offre',        motCle: /^offres?$/ },
      contrats:     { dossier: 'Notification', motCle: /notification/ },
      notification: { dossier: 'Notification', motCle: /notification/ },
      avenants:     { dossier: 'Avenants',     motCle: /avenant/ },
    },
  },
  historique: {
    label: 'Mandat / Note de cadrage / Contrats signés / Avenants / Pièces de marché (marchés déjà publiés)',
    dossiers: {
      mandat:       { dossier: '01 Mandat',                           motCle: /\bmandat/ },
      cadrage:      { dossier: '02 Note de cadrage & Préconisations', motCle: /cadrage/ },
      contrats:     { dossier: '03 Contrats signés',                  motCle: /contrat/ },
      notification: { dossier: '03 Contrats signés',                  motCle: /contrat/ },
      avenants:     { dossier: '04 Avenants',                         motCle: /avenant/ },
      pieces:       { dossier: 'Pièces de marché',                    motCle: /pieces? de marche/ },
    },
  },
};
export const MODELE_DEFAUT = 'harmonise';

/** Le dossier « Centrale d'achats » du serveur est en lecture seule : jamais une destination. */
export const estProtege = chemin => /centrale d ?achats?/.test(norm(chemin));

export const rubriqueById = id => RUBRIQUES.find(r => r.id === id);

/** Un dossier CLCC a la forme « Ville - Nom du centre » et ne commence pas par un chiffre. */
export const isClccFolder = name => !/^\d/.test(name) && / - /.test(name);

// ─── Classement d'un fichier ──────────────────────────────────────────────────

const RX_ADMIN = /\bdc ?[124]\b|\bdume\b|k ?bis|\brib\b|iban|attestation|urssaf|assurance|fiscal|sociale|delegation|pouvoir|confidentialite|honneur|registre|\bouv ?\d|\bnoti ?\d|candidature|contact|rgc|reglement/;
const RX_FIN   = /\bbpu\b|bordereau|chiffrage|\boptim|tarif|\bprix\b|devis|financement|remise|\btco\b/;
const RX_TECH  = /\bqt\b|questionnaire|annexe 1\b|memoire|technique|manuel|manual|datasheet|brochure|notice|cyber|\brse\b|formation|maintenance|planning|certificat|\biso\b|\bce\b|vigilance|reference/;

/**
 * Propose la rubrique SharePoint d'un fichier à partir de son nom.
 * @returns {{ rubrique, sous?, ordre?, complement?, confiance: 'regle'|'defaut', raison }}
 */
export function classifyFile(name, dossiers = []) {
  const ext = (String(name).match(/\.[^.]+$/) || [''])[0].toLowerCase();
  const n = norm(String(name).replace(/\.[^.]+$/, ''));
  const signable = ext === '.pdf' || ext === '.p7m';
  const annexe = /^annexe \d/.test(n);
  const hit = (rubrique, raison, extra = {}) => ({ rubrique, confiance: 'regle', raison, ...extra });

  if (/\bavenant|offre promo/.test(n)) return hit('avenants', 'avenant / offre promo');
  if (/\bmandat\b/.test(n) && !/mandataire|delegation|signature|pouvoir/.test(n)) return hit('mandat', 'mandat de rattachement');
  if (/note de cadrage|comite strategique|preconisation/.test(n)) return hit('cadrage', 'note de cadrage');

  if (/notification|attribution|\bnoti ?\d|courrier|certificate? (de )?signature|audit trail|yousign|preuve de signature/.test(n)) return hit('notification', 'notification / preuve de signature');

  if (signable && !annexe) {
    if (/mise au point|\bmap\b/.test(n)) return hit('contrats', 'mise au point', { ordre: 1 });
    if (/acte d ?engagement|attri ?1|\bae\b/.test(n)) return hit('contrats', "acte d'engagement", { ordre: 2 });
    if (/\bcctp\b|clauses techniques/.test(n)) return hit('contrats', 'CCTP', { ordre: 3 });
    if (/\bccap\b|clauses administratives/.test(n)) {
      const complement = /complement/.test(n);
      return hit('contrats', complement ? 'complément CCAP' : 'CCAP', { ordre: 4, complement });
    }
    if (/\bbpu\b|bordereau (de )?prix/.test(n)) return hit('contrats', 'BPU signé', { ordre: 5 });
  }

  if (RX_ADMIN.test(n)) return hit('pieces', 'pièce administrative', { sous: 'Administratif' });
  if (RX_FIN.test(n))   return hit('pieces', 'pièce financière', { sous: 'Financier' });
  if (RX_TECH.test(n))  return hit('pieces', 'pièce technique', { sous: 'Technique' });
  // Nom non parlant : on se rabat sur le nom des sous-dossiers du fournisseur
  const d = norm(dossiers.join(' '));
  if (/administrati|candidature/.test(d)) return hit('pieces', 'sous-dossier administratif', { sous: 'Administratif' });
  if (/financi|\bprix\b|\bbpu\b/.test(d)) return hit('pieces', 'sous-dossier financier', { sous: 'Financier' });
  if (/techni|documentation|brochure|manuel/.test(d)) return hit('pieces', 'sous-dossier technique', { sous: 'Technique' });
  return { rubrique: 'pieces', sous: 'Technique', confiance: 'defaut', raison: 'non reconnu — rangé par défaut' };
}

// ─── Regroupement par fournisseur ─────────────────────────────────────────────

const RX_LOT = /^lot[\s_\-]*(?:n[°r]?\s*)?(\d+)\b/i;
const RX_COMPLEMENT = /^compl[eéè]ments?\s+(?:\d+\s+)?(.+?)(?:\s+lot\s+.*)?$/i;

/**
 * Déduit fournisseur et lot de chaque fichier à partir de son chemin.
 * Gère « Fournisseur/… », « LotN/Fournisseur/… » et les dossiers enveloppes.
 * @param {string[]} paths chemins relatifs avec « / »
 */
export function groupFiles(paths) {
  // Même normalisation que le moteur d'analyse (régularisations, pièces à la racine d'un lot, noms inversés) ;
  // le chemin d'origine est conservé dans « path », seul le découpage est normalisé.
  const plan = planDepuisChemins(paths);
  let split = paths.map(p => ({ path: p, seg: normaliserChemin(plan, p).split('/') }));
  // Retire les dossiers enveloppes : un dossier unique qui contient tous les sous-dossiers
  // (les fichiers posés à côté de lui, ex. un tableau d'ouverture des plis, restent « communs »).
  for (let garde = 0; garde < 4; garde++) {
    const enDossier = split.filter(f => f.seg.length > 1);
    const premier = enDossier[0]?.seg[0];
    if (!premier || RX_LOT.test(premier) || !enDossier.every(f => f.seg[0] === premier)) break;
    if (!enDossier.some(f => f.seg.length > 2)) break; // ce dossier contient directement les fichiers : c'est un fournisseur
    split = split.map(f => f.seg.length > 1 ? { ...f, seg: f.seg.slice(1) } : f);
  }
  return split.map(({ path, seg }) => {
    const dirs = seg.slice(0, -1);
    const name = seg[seg.length - 1];
    let lot = null, i = 0;
    const m = dirs[0] && dirs[0].match(RX_LOT);
    if (m) { lot = parseInt(m[1], 10); i = 1; }
    let fournisseur = dirs[i] || '';
    const c = fournisseur.match(RX_COMPLEMENT);
    if (c) fournisseur = c[1].trim();
    // Marqueur de suivi ajouté par l'acheteur en fin de nom de dossier (« AIXIAL OK », « X validé »)
    fournisseur = fournisseur.replace(/\s+(ok|valid[eé]e?)\s*$/i, '').replace(/[\s\-_]*\(?\s*(?:non[\s\-_]*conformes?|rejet[ée]e?s?|[ée]cart[ée]e?s?)\s*\)?\s*$/i, '').trim();
    if (lot == null) { const ml = name.match(/lot[\s_\-]*(\d+)/i); if (ml) lot = parseInt(ml[1], 10); }
    return { path, name, fournisseur, lot, dossiers: dirs.slice(i + 1) };
  });
}

/** Liste des fournisseurs (clé compacte → nom affiché, nb de fichiers, lots). */
export function listFournisseurs(items) {
  const map = new Map();
  for (const it of items) {
    if (!it.fournisseur) continue;
    const k = compact(it.fournisseur);
    if (!map.has(k)) map.set(k, { key: k, nom: it.fournisseur, nb: 0, lots: new Set() });
    const f = map.get(k);
    f.nb++;
    if (it.lot != null) f.lots.add(it.lot);
  }
  return [...map.values()]
    .map(f => ({ ...f, lots: [...f.lots].sort((a, b) => a - b) }))
    .sort((a, b) => a.nom.localeCompare(b.nom));
}

/** CLCC destinataire d'un mandat : la ville du centre doit figurer dans le nom du fichier. */
export function clccForFile(name, clccNames) {
  const n = norm(name);
  const hits = clccNames.filter(c => {
    const ville = norm(c.split(' - ')[0]);
    return ville.split(' ').some(tok => tok.length >= 4 && new RegExp('\\b' + tok + '\\b').test(n));
  });
  return hits.length === 1 ? hits[0] : null;
}

// ─── Plan de classement ───────────────────────────────────────────────────────

/**
 * Construit le plan : une ligne par fichier, avec sa destination relative au
 * dossier du marché. Seuls les fournisseurs titulaires sont diffusés.
 *
 * @param {Array} items sortie de groupFiles
 * @param {object} opts
 * @param {Set<string>|string[]} opts.titulaires clés compactes des titulaires
 * @param {object} [opts.overrides] { [path]: { rubrique, sous, ordre } } corrections manuelles ou Claude
 */
export function buildPlan(items, { titulaires = [], overrides = {}, modele = MODELE_DEFAUT } = {}) {
  const dossiers = (MODELES[modele] || MODELES[MODELE_DEFAUT]).dossiers;
  const tit = new Set([...titulaires].map(compact));
  const lignes = items.map(it => {
    let auto = classifyFile(it.name, it.dossiers);
    // Un « mandat » ou une « note » rangés chez un fournisseur sont des pièces de son offre
    if (it.fournisseur && (auto.rubrique === 'mandat' || auto.rubrique === 'cadrage')) {
      auto = { rubrique: 'pieces', sous: 'Administratif', confiance: 'regle', raison: 'pièce administrative' };
    }
    const ov = overrides[it.path];
    const c = ov ? { ...auto, ...ov, confiance: ov.source || 'manuel', raison: ov.raison || 'corrigé' } : auto;
    const rub = rubriqueById(c.rubrique) || rubriqueById('pieces');
    const estTitulaire = !!it.fournisseur && tit.has(compact(it.fournisseur));
    let statut = 'a-diffuser';
    if (rub.id === 'ignore') statut = 'ignore';
    else if (!dossiers[rub.id]) statut = 'hors-modele';
    else if (rub.parFournisseur && !it.fournisseur && !rub.communPossible) statut = 'sans-fournisseur';
    else if (rub.parFournisseur && it.fournisseur && !estTitulaire) statut = 'non-titulaire';
    return { ...it, ...c, rubrique: rub.id, statut, destName: it.name };
  });

  // Même fichier déposé dans plusieurs lots : une seule copie par dossier de destination
  const vus = new Set();
  for (const l of lignes) {
    if (l.statut !== 'a-diffuser') continue;
    const k = [l.rubrique, compact(l.fournisseur), l.rubrique === 'pieces' ? l.sous : '', l.name.toLowerCase()].join('|');
    if (vus.has(k)) l.statut = 'doublon'; else vus.add(k);
  }

  // Numérotation des pièces contractuelles : 1_MAP, 2_AE, 3_CCTP, 4_1_CCAP, 4_2_Complément, 5_BPU
  const parFournisseur = new Map();
  for (const l of lignes) {
    if (l.rubrique !== 'contrats' || l.statut !== 'a-diffuser') continue;
    const k = compact(l.fournisseur);
    if (!parFournisseur.has(k)) parFournisseur.set(k, []);
    parFournisseur.get(k).push(l);
  }
  for (const group of parFournisseur.values()) {
    const byOrdre = new Map();
    for (const l of group) {
      const o = l.ordre || 9;
      if (!byOrdre.has(o)) byOrdre.set(o, []);
      byOrdre.get(o).push(l);
    }
    for (const [o, ls] of byOrdre) {
      ls.sort((a, b) => (a.complement ? 1 : 0) - (b.complement ? 1 : 0) || a.name.localeCompare(b.name));
      ls.forEach((l, i) => {
        if (/^\d+[_\-. ]/.test(l.name) || o === 9) return;
        l.destName = (ls.length > 1 ? `${o}_${i + 1}_` : `${o}_`) + l.name;
      });
    }
  }

  for (const l of lignes) {
    const rub = rubriqueById(l.rubrique);
    l.dest = l.statut === 'a-diffuser'
      ? [dossiers[rub.id].dossier, rub.parFournisseur && l.fournisseur ? l.fournisseur.toUpperCase() : null, l.rubrique === 'pieces' ? (l.sous || 'Technique') : null, l.destName].filter(Boolean)
      : null;
  }
  return lignes;
}

// ─── Résolution d'un dossier existant ─────────────────────────────────────────

/**
 * Retrouve, parmi les dossiers existants, celui qui correspond au dossier voulu
 * même si son nom diffère (« 1 - Mandat » / « 01 Mandat », code PPExxx, « & » / « et »…).
 * @param {'famille'|'marche'|'rubrique'|'fournisseur'|'exact'} mode
 * @returns {{ status: 'ok'|'manquant'|'ambigu', name: string }}
 */
export function resolveName(existing, wanted, mode, motCle) {
  const one = list => list.length === 1 ? { status: 'ok', name: list[0] }
    : list.length > 1 ? { status: 'ambigu', name: wanted } : null;

  let r = one(existing.filter(n => n === wanted));
  if (r) return r;
  if (mode === 'marche') {
    const code = codePrefix(wanted);
    if (code) { r = one(existing.filter(n => codePrefix(n) === code)); if (r) return r; }
  }
  if (mode === 'fournisseur') {
    r = one(existing.filter(n => compact(n) === compact(wanted)));
    if (r) return r;
  }
  if (mode !== 'exact') {
    r = one(existing.filter(n => normFolder(n) === normFolder(wanted)));
    if (r) return r;
  }
  if (mode === 'rubrique') {
    if (motCle) { r = one(existing.filter(n => motCle.test(normFolder(n)))); if (r) return r; }
  }
  return { status: 'manquant', name: wanted };
}

// ─── Exécution (simulation ou copie) ──────────────────────────────────────────

/**
 * Copie (ou simule) le plan dans chaque CLCC.
 *
 * L'adaptateur isole l'accès aux fichiers (navigateur ou Node) :
 *   listDirs(dir) → string[]            getDir(dir, name, create) → dir | null
 *   fileExists(dir, name) → boolean     copy(sourcePath, dir, name) → void
 *
 * @returns {Promise<Array>} journal : { clcc, fichier, destination, statut }
 */
export async function executePlan({ adapter, libRoot, clccs, famille, marche, plan, modele = MODELE_DEFAUT, dryRun = true, creer = true, ecraser = false, onProgress = () => {} }) {
  const journal = [];
  const aDiffuser = plan.filter(l => l.statut === 'a-diffuser');
  const log = (clcc, l, destination, statut) => journal.push({ clcc, fichier: l ? l.path : '-', destination, statut });

  for (const clcc of clccs) {
    onProgress(clcc);
    const cache = new Map(); // chemin résolu → { dir, virtuel }

    // Descend d'un niveau en résolvant le nom ; en simulation, un dossier à créer est « virtuel ».
    const descend = async (parent, wanted, mode, motCle) => {
      const key = parent.path + '/' + wanted;
      if (cache.has(key)) return cache.get(key);
      let out;
      if (parent.virtuel) out = { dir: null, virtuel: true, path: key, name: wanted, etat: 'a-creer' };
      else {
        const r = resolveName(await adapter.listDirs(parent.dir), wanted, mode, motCle);
        if (r.status === 'ambigu') out = { etat: 'ambigu', path: key, name: wanted };
        else if (r.status === 'ok') out = { dir: await adapter.getDir(parent.dir, r.name, false), path: parent.path + '/' + r.name, name: r.name, etat: 'ok' };
        else if (!creer) out = { etat: 'manquant', path: key, name: wanted };
        else if (dryRun) out = { dir: null, virtuel: true, path: key, name: wanted, etat: 'a-creer' };
        else out = { dir: await adapter.getDir(parent.dir, wanted, true), path: key, name: wanted, etat: 'cree' };
      }
      cache.set(key, out);
      return out;
    };

    const clccDir = await adapter.getDir(libRoot, clcc, false);
    if (!clccDir) { log(clcc, null, clcc, 'erreur : dossier du centre introuvable'); continue; }
    const racine = { dir: clccDir, path: clcc };
    const fam = await descend(racine, famille, 'famille');
    const mar = fam.dir || fam.virtuel ? await descend(fam, marche, 'marche') : fam;
    if (!mar.dir && !mar.virtuel) {
      log(clcc, null, `${famille}/${marche}`, mar.etat === 'ambigu' ? 'erreur : plusieurs dossiers correspondent' : 'ignoré : dossier du marché absent');
      continue;
    }

    for (const l of aDiffuser) {
      if (l.rubrique === 'mandat') {
        const cible = clccForFile(l.name, clccs);
        if (cible !== clcc) { if (!cible && clcc === clccs[0]) log('-', l, l.dest.join('/'), 'à router à la main : centre non identifié dans le nom'); continue; }
      }
      let cur = mar, bloque = null;
      const dossiers = l.dest.slice(0, -1);
      for (let i = 0; i < dossiers.length && !bloque; i++) {
        const mode = i === 0 ? 'rubrique' : (i === 1 && rubriqueById(l.rubrique).parFournisseur && l.fournisseur ? 'fournisseur' : 'famille');
        cur = await descend(cur, dossiers[i], mode, i === 0 ? MODELES[modele]?.dossiers[l.rubrique]?.motCle : undefined);
        if (!cur.dir && !cur.virtuel) bloque = cur;
      }
      const destination = (bloque ? bloque.path : cur.path).split('/').slice(1).join('/') + (bloque ? '' : '/' + l.destName);
      if (bloque) { log(clcc, l, destination, bloque.etat === 'ambigu' ? 'erreur : plusieurs dossiers correspondent' : 'ignoré : dossier absent'); continue; }

      const existe = cur.virtuel ? false : await adapter.fileExists(cur.dir, l.destName);
      if (existe && !ecraser) { log(clcc, l, destination, 'déjà présent — non modifié'); continue; }
      if (dryRun) { log(clcc, l, destination, existe ? 'à remplacer' : (cur.virtuel ? 'à copier (dossier à créer)' : 'à copier')); continue; }
      try {
        await adapter.copy(l.path, cur.dir, l.destName);
        log(clcc, l, destination, existe ? 'remplacé' : 'copié');
      } catch (e) {
        log(clcc, l, destination, 'erreur : ' + (e?.message || e));
      }
    }
  }
  return journal;
}

export function journalToCsv(journal) {
  const esc = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  return '﻿' + ['date;clcc;fichier;destination;statut',
    ...journal.map(j => [new Date().toISOString().slice(0, 19).replace('T', ' '), j.clcc, j.fichier, j.destination, j.statut].map(esc).join(';')),
  ].join('\r\n');
}

/** Résumé d'un journal : nombre de lignes par statut (regroupé sur le mot de tête). */
export function resumeJournal(journal) {
  const out = {};
  for (const j of journal) { const k = j.statut.split(' :')[0]; out[k] = (out[k] || 0) + 1; }
  return out;
}

// ─── Positionnement des centres sur les marchés ───────────────────────────────

/** Clé d'un marché dans la bibliothèque : son code (« PPE037 ») s'il en a un, sinon son nom normalisé.
 *  Les centres nomment le même marché de dix façons différentes ; le code, lui, ne varie pas. */
export const cleMarche = name => codePrefix(name) || normFolder(name);

/**
 * Lit la bibliothèque « Marchés attribués » et relève, pour chaque marché et chaque centre :
 * le dossier existe-t-il, combien de fichiers contient-il, un mandat y est-il déposé, quelles rubriques.
 * Lecture seule. `adapter.listEntries(dir)` → [{ name, kind: 'file' | 'directory', handle }].
 * @param {object} p
 * @param {string} [p.marche]  ne relever que ce marché (nom ou code) ; sinon tous
 * @returns {Promise<{ marches: Array<{ cle, libelle, famille, parCentre: Object<string, {dossier, fichiers, mandat, rubriques}> }> }>}
 */
export async function releverPositionnement({ adapter, libRoot, clccs, marche = '', onProgress = () => {} }) {
  const cible = marche ? cleMarche(marche) : null;
  const marches = new Map();
  const compter = async (dir, chemin = '', prof = 0) => {
    let fichiers = 0, mandat = false;
    if (prof > 6) return { fichiers, mandat };
    for (const e of await adapter.listEntries(dir)) {
      if (e.kind === 'file') {
        if (/^(desktop\.ini|thumbs\.db)$/i.test(e.name) || e.name.startsWith('~')) continue;
        fichiers++;
        if (/mandat/i.test(chemin + '/' + e.name)) mandat = true;
      } else {
        const r = await compter(e.handle, chemin + '/' + e.name, prof + 1);
        fichiers += r.fichiers; mandat = mandat || r.mandat;
      }
    }
    return { fichiers, mandat };
  };
  for (let i = 0; i < clccs.length; i++) {
    const clcc = clccs[i];
    onProgress(`${i + 1}/${clccs.length} — ${clcc}`);
    const dCentre = await adapter.getDir(libRoot, clcc, false);
    if (!dCentre) continue;
    for (const fam of (await adapter.listEntries(dCentre)).filter(e => e.kind === 'directory')) {
      for (const m of (await adapter.listEntries(fam.handle)).filter(e => e.kind === 'directory')) {
        if (/mandats? de rattachement/i.test(m.name)) continue; // mandats généraux, pas un marché
        const cle = cleMarche(m.name);
        if (cible && cle !== cible) continue;
        const k = fam.name + '|' + cle;
        if (!marches.has(k)) marches.set(k, { cle, libelle: m.name, famille: fam.name, noms: {}, parCentre: {} });
        const fiche = marches.get(k);
        fiche.noms[m.name] = (fiche.noms[m.name] || 0) + 1;
        const { fichiers, mandat } = await compter(m.handle);
        const rubriques = (await adapter.listEntries(m.handle)).filter(e => e.kind === 'directory').map(e => e.name);
        const prec = fiche.parCentre[clcc]; // un centre peut avoir deux dossiers pour le même marché (variantes de nom)
        fiche.parCentre[clcc] = { dossier: prec ? prec.dossier : m.name, fichiers: (prec?.fichiers || 0) + fichiers, mandat: !!prec?.mandat || mandat, rubriques: [...new Set([...(prec?.rubriques || []), ...rubriques])] };
      }
    }
  }
  const liste = [...marches.values()].map(f => {
    // Libellé retenu : la variante de nom la plus fréquente chez les centres
    f.libelle = Object.entries(f.noms).sort((a, b) => b[1] - a[1])[0][0];
    return f;
  }).sort((a, b) => a.famille.localeCompare(b.famille) || a.libelle.localeCompare(b.libelle, 'fr', { numeric: true }));
  return { marches: liste };
}

/** État d'un centre sur un marché : 'mandat' | 'dossier' (fichiers sans mandat) | 'vide' | 'absent'. */
export const etatCentre = c => !c ? 'absent' : c.mandat ? 'mandat' : c.fichiers > 0 ? 'dossier' : 'vide';
