/**
 * analyseFolder.js
 * Logique de scan et compilation de dossiers AO fournisseurs.
 * Paramétré par une config marché (lots, docLabels, bpuReq, lotSheets…).
 *
 * Extrait de AnalyseMarche.jsx pour être réutilisable par marché.
 */
import XLSX from 'xlsx-js-style';
import JSZip from 'jszip';
import { extractContactsFromWorkbook } from './analysePipeline/contactExtractor.js';
import { arborescenceNormalisee } from './normaliserOffres.js';
import { extractContactFromPdfFile, extractAllContactsFromPdfFile } from './analysePipeline/pdfContact.js';
import { extractContactFromDocxFile, extractAllContactsFromDocxFile } from './analysePipeline/docxContact.js';

// ─── Helpers fichiers ─────────────────────────────────────────────────────────

/** Dossier d'archives des plis (« 00 zip », « Archives ») : doublon des offres dézippées, jamais un fournisseur. */
export const estDossierArchives = name => /^\d{0,2}[\s_\-]*(?:zips?|archives?)$/i.test(String(name || '').trim());

export async function getAllFiles(dirHandle, path = '') {
  const files = [];
  for await (const [name, handle] of dirHandle.entries()) {
    if (name.startsWith('~') || name.startsWith('.')) continue;
    if (handle.kind === 'directory' && estDossierArchives(name)) continue;
    const fullPath = path ? path + '/' + name : name;
    if (handle.kind === 'file') files.push({ name, path: fullPath, handle });
    else files.push(...await getAllFiles(handle, fullPath));
  }
  return files;
}

export async function getSubdirs(dirHandle) {
  const dirs = [];
  for await (const [name, handle] of dirHandle.entries()) {
    if (handle.kind === 'directory' && !name.startsWith('.') && !estDossierArchives(name)) dirs.push({ name, handle });
  }
  return dirs.sort((a, b) => a.name.localeCompare(b.name));
}

export async function findStdDir(dirHandle, depth = 0) {
  if (depth > 5) return null;
  const norm = s => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const entries = [];
  for await (const [name, handle] of dirHandle.entries()) entries.push([name, handle]);

  for (const [name, handle] of entries) {
    if (handle.kind === 'directory' && norm(name) === 'standardises') return handle;
  }

  const hasQT = entries.some(([n, h]) => h.kind === 'file' && /_qt_standardis/i.test(n) && !n.startsWith('~'));
  const subNorm = new Set(entries.filter(([, h]) => h.kind === 'directory').map(([n]) => norm(n)));
  if (hasQT) return dirHandle;
  // Un sous-dossier « BPU », « RSE » ou « Chiffrage » ne désigne un dossier de fichiers standardisés
  // que s'il contient réellement un fichier « …_standardisé.xlsx ». Sinon c'est le rangement
  // d'un fournisseur (ex. « FOURNISSEUR/RSE/questionnaire.xlsx ») et il ne faut pas s'y arrêter.
  if (subNorm.has('bpu') || subNorm.has('rse') || subNorm.has('chiffrage')) {
    for (const [name, handle] of entries) {
      if (handle.kind !== 'directory' || !['bpu', 'rse', 'chiffrage', 'qt'].includes(norm(name))) continue;
      for await (const [n, h] of handle.entries()) {
        if (h.kind === 'file' && /standardis/i.test(norm(n)) && !n.startsWith('~')) return dirHandle;
      }
    }
  }

  const SKIP = new Set(['standardises', 'compilation', '__pycache__', 'node_modules']);
  for (const [name, handle] of entries) {
    if (handle.kind !== 'directory' || name.startsWith('.') || SKIP.has(norm(name))) continue;
    const found = await findStdDir(handle, depth + 1);
    if (found) return found;
  }
  return null;
}

export async function findSubdirByName(dirHandle, name) {
  const norm = s => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  for await (const [n, h] of dirHandle.entries()) {
    if (h.kind === 'directory' && norm(n) === norm(name)) return h;
  }
  return null;
}

export async function listXlsxFiles(dirHandle, suffixRe) {
  const files = [];
  for await (const [name, handle] of dirHandle.entries()) {
    if (handle.kind === 'file' && /\.xlsx$/i.test(name) && !name.startsWith('~')) {
      const supName = name.replace(suffixRe, '').trim();
      files.push({ name, handle, supName });
    }
  }
  return files.sort((a, b) => a.supName.localeCompare(b.supName));
}

// ─── Helpers valeurs ──────────────────────────────────────────────────────────

const NA_VALS = new Set(['na', 'n/a', 'n.a.', 'n.a', 'non applicable', 'néant', 'neant', '-']);
export const isRealVal = v => { const s = String(v || '').trim().toLowerCase(); return s !== '' && !NA_VALS.has(s); };

/**
 * Normalisation aggressive pour rapprocher les noms fournisseurs entre sources.
 * Ex : "CAMO" ≈ "Camo medical", "DERODES" ≈ "DERODES PARTNERS",
 *      "AGATE life sciences" ≈ "AGATE LIFE SCIENCES"
 *
 * Stratégie : minuscules, sans accents, sans suffixes corporate, sans
 * mots génériques (life sciences, partners, sas, sa, sarl, group, etc.)
 */
const SUP_STOPWORDS = new Set([
  'sas', 'sa', 'sarl', 'sasu', 'eurl', 'snc', 'scop', 'gie', 'sci',
  'group', 'groupe', 'holding', 'company', 'co', 'inc', 'ltd', 'llc', 'plc',
  'partners', 'partner', 'consulting', 'consultants', 'consultant',
  'services', 'service', 'solutions', 'solution',
  'life', 'sciences', 'science', 'health', 'healthcare', 'medical', 'pharma',
  'france', 'fr', 'international', 'intl', 'europe', 'eu',
  'agency', 'agence', 'societe', 'cie',
]);

/**
 * Détecte si un nom de dossier est un "complément" d'un fournisseur existant.
 * Patterns reconnus : "complément XX Fournisseur", "Complement Fournisseur",
 *                     "Fournisseur complément", "Fournisseur - complément"
 * @returns {string|null} le nom du fournisseur de base, ou null si ce n'est pas un complément
 */
export function extractComplementBase(dirName) {
  const s = String(dirName || '').trim();
  // Détecte si le nom commence par "complément(s)" (singulier ou pluriel, avec/sans accent)
  const m1 = s.match(/^compl[eéè]ments?\s+(?:\d+\s+)?(.+)$/i);
  if (m1) {
    // Nettoie les infos de lot/référence après le nom du fournisseur
    // ex: "Compléments Qualimedis Lot nr 1 uRT506c UIH" → "Qualimedis"
    let name = m1[1].trim();
    name = name.replace(/\s+lot\s+.*/i, '').trim();
    return name || null;
  }
  // "NomFournisseur complément(s)" ou "NomFournisseur - complément(s) XX"
  const m2 = s.match(/^(.+?)\s*[-–—]?\s*compl[eéè]ments?(?:\s+\d+)?$/i);
  if (m2) return m2[1].trim();
  return null;
}

export const normSupName = s => {
  const base = String(s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+ok$/i, '')
    // Mention ajoutée par l'acheteur au nom du dossier (« Fournisseur-non conforme »)
    .replace(/[\s\-_]*\(?\s*(?:non[\s\-_]*conformes?|rejete?e?s?|ecarte?e?s?)\s*\)?\s*$/i, '')
    .replace(/[\(\)\[\]\.,;:'"\/\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Garde la version "loose" : tokens significatifs (≥ 2 caractères, pas stopwords)
  const tokens = base.split(' ').filter(t => t.length >= 2 && !SUP_STOPWORDS.has(t));
  return tokens.length ? tokens.join(' ') : base;
};

/**
 * Cherche dans un index la meilleure correspondance d'un nom fournisseur.
 * @param {string} target - nom à matcher
 * @param {string[]} candidates - noms candidats (déjà normalisés)
 * @returns {{match: string|null, score: number}}
 */
export function fuzzyMatchSupplier(target, candidates) {
  const t = normSupName(target);
  if (!t) return { match: null, score: 0 };
  let best = null, bestScore = 0;
  for (const c of candidates) {
    let score = 0;
    if (c === t) score = 1;
    else if (c.includes(t) || t.includes(c)) {
      score = Math.min(c.length, t.length) / Math.max(c.length, t.length);
    } else {
      // Jaccard sur tokens
      const tt = new Set(t.split(' '));
      const cc = new Set(c.split(' '));
      const inter = [...tt].filter(x => cc.has(x)).length;
      const union = new Set([...tt, ...cc]).size;
      score = union > 0 ? inter / union : 0;
    }
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return { match: bestScore >= 0.5 ? best : null, score: bestScore };
}

export async function readXlsxHandle(fileHandle) {
  const file = await fileHandle.getFile();
  const buf = await file.arrayBuffer();
  return XLSX.read(buf, { type: 'array' });
}

const normPath = s => {
  let r = s
    // Fix UTF-8 mojibake (UTF-8 bytes read as Latin-1) BEFORE lowercasing
    .replace(/Ã©/g, 'e').replace(/Ã¨/g, 'e').replace(/Ã /g, 'a').replace(/Ã®/g, 'i')
    .replace(/Ã´/g, 'o').replace(/Ã¹/g, 'u').replace(/Ã§/g, 'c').replace(/Ã«/g, 'e')
    .replace(/Ã¢/g, 'a').replace(/Ã¯/g, 'i').replace(/Ã¼/g, 'u').replace(/Ã»/g, 'u')
    // Accents décomposés mal décodés (« eÌ\u0081 » pour « é ») et variante « +Â¬ »
    .replace(/Ì[\u0080-\u00bf\u0300-\u036f]?/g, '').replace(/\+Â¬/g, 'e')
    // Autres décodages fautifs fréquents des archives : accent combinant (« e╠ü » pour « é »), apostrophe typographique (« ÔÇÖ »)
    .replace(/╠[\u0080-\uffff]?/g, '').replace(/ÔÇÖ|ÔÇÿ/g, "'")
    .replace(/├[®¿¬½]/g, 'e').replace(/├[áó]/g, 'a').replace(/├[┤╢]/g, 'o').replace(/├º/g, 'c').replace(/├[╣╗]/g, 'u').replace(/├[«»]/g, 'i')
    .toLowerCase();
  // Fix lowercase mojibake too (ã© → e, ã¨ → e, etc.)
  r = r.replace(/ã©/g, 'e').replace(/ã¨/g, 'e').replace(/ã¢/g, 'a').replace(/ã®/g, 'i')
    .replace(/ã´/g, 'o').replace(/ã¹/g, 'u').replace(/ã§/g, 'c').replace(/ã«/g, 'e')
    .replace(/ã¯/g, 'i').replace(/ã¼/g, 'u').replace(/ã»/g, 'u').replace(/ã /g, 'a');
  // Strip remaining non-ASCII sequences and normalize quotes/special chars
  r = r.replace(/[+]?[âãäåæ][\x80-\xbf]?/g, '').replace(/Â®/gi, '').replace(/â/g, '');
  r = r.replace(/[\u2018\u2019\u201C\u201D\u0060\u00B4']/g, ' '); // quotes → space (pour matching)
  r = r.replace(/\u2026/g, '...'); // ellipsis
  r = r.replace(/[\u2013\u2014]/g, '-'); // en/em dash
  r = r.replace(/[\/]/g, ' '); // slash → space
  return r.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[_\-]/g, ' ').replace(/\s+/g, ' ').trim();
};

// ─── Détection documents ──────────────────────────────────────────────────────

const DOC_RULES = {
  // Questionnaire technique remis en PDF (signé) : la pièce est fournie
  'QT PDF': {
    ext: ['.pdf', '.p7m'],
    anyName: ['questionnaire technique', 'questionnaires techniques', 'questionnaire tech'],
    exclude: ['rse', 'securite', 'cyber', 'vierge'],
    excludeOnName: true,
  },
  'QT (Annexe 1)': {
    ext: ['.xls', '.xlsx'],
    any: ['annexe 1', 'annexe1', 'qt lot', 'qt_lot', 'questionnaire technique',
          'questionnaire tech', 'cctp annexe', 'qt-lot', ' qt '],
    exclude: ['annexe 3', 'annexe3', 'annexe 5', 'annexe5', 'bpu', 'chiffrage', 'rse',
              'bordereau', 'standardis'],
  },
  'BPU (Annexe 5)': {
    ext: ['.xls', '.xlsx', '.pdf', '.p7m'],
    any: ['annexe 5', 'annexe5', 'bpu', 'bordereau de prix', 'bordereau prix', 'borderaux prix', 'borderau prix',
          'bordereau unitaire', 'tarifs', 'grille tarifaire', 'grille de prix'],
    exclude: ['annexe 3', 'annexe3', 'chiffrage', 'standardis'],
  },
  'Optim. Tarifaire': {
    ext: ['.xls', '.xlsx'],
    any: ['optim', 'optimisation tarifaire', 'remise', 'tarif optim', 'grille remise'],
    exclude: ['standardis'],
  },
  'BPU Chiffrage': {
    ext: ['.xls', '.xlsx'],
    any: ['annexe 3', 'annexe3', 'chiffrage', 'chiffre', 'estimation', 'valorisation',
          'bordereau chiffrage', 'mission type', 'detail estimatif', 'dqe', 'simulation'],
    exclude: ['annexe 5', 'annexe5', 'standardis', 'retroplanning', 'planning',
              'chiffre d affaire', 'chiffre affaire', 'chiffres d affaire', 'chiffres affaire',
              'chiffres cles', 'questionnaire', ' qt '],
  },
  'Questionnaire RSE': {
    ext: ['.xls', '.xlsx', '.pdf', '.doc', '.docx'],
    any: ['questionnaire rse', 'quest rse', 'questionnaire developpement durable', 'questionnaire dd',
          'responsabilite sociale', 'responsabilite environnementale', 'annexe rse', 'annexe 8'],
    // Un classeur « … RSE.xlsx » est un questionnaire ; un PDF « RSE … » est un document libre
    regexName: [/(?:^|[\s_\-])rse(?:[\s_\-.]).*\.xlsx?$/, /(?:^|[\s_\-])rse\.xlsx?$/, /developpement durable.*\.xlsx?$/, /environnement.*\.xlsx?$/],
    exclude: ['standardis'],
  },
  'CCAP signé': {
    ext: ['.pdf', '.p7m'],
    any: ['ccap', 'clauses administratives particulieres', 'clauses admin',
          'cahier des clauses admin', 'conditions administratives'],
    // (un fichier « CCAP_CCTP_signés » vaut pour les deux pièces)
    exclude: ['bpu', 'bordereau', 'annexe 5', 'annexe5', 'reserves ccap', 'derogations ccap', 'ccap annexe',
              'ccap additif', 'additif ccap', 'additif au ccap', 'fiche contact', 'fiche-contact', 'fiche_contact', 'ccap fiche', 'ccap qrse', 'ccap-qrse', 'ccap_fiche',
              // « CCAP_Form… » (formulaire) mais pas « CCAP_Formation_… » (marché de formation)
              /ccap[\s_\-]form(?!ation)/,
              'complement ccap', 'ccap complement', 'complement au ccap', 'complement du ccap', 'ccap reserves', 'ccap annexe complementaire'],
  },
  'CCTP signé': {
    ext: ['.pdf', '.p7m'],
    any: ['cctp', 'clauses techniques particulieres', 'clauses tech',
          'cahier technique', 'specifications techniques'],
    exclude: ['annexe 1', 'annexe1', 'qt', 'bpu', 'bordereau'],
  },
  'DC1': {
    ext: ['.pdf', '.p7m', '.doc', '.docx', '.xlsx'],
    any: ['dc1', 'lettre de candidature', 'lettre candidature',
          'habilitation mandataire', 'declaration candidature', 'formulaire dc1',
          'candidature lettre', 'pouvoir mandataire'],
    regexAny: [/(?:^|[\s_\-])dc ?1(?:[\s_\-.]|$)/],
    // (un fichier « DC1_DC2 » vaut pour les deux formulaires)
    exclude: [],
  },
  'DC2': {
    ext: ['.pdf', '.p7m', '.doc', '.docx', '.xlsx'],
    any: ['dc2', 'declaration du candidat', 'declaration candidat',
          'renseignements du candidat', 'renseignements candidat',
          'renseignements entreprise', 'formulaire dc2', 'capacites candidat'],
    regexAny: [/(?:^|[\s_\-])dc ?2(?:[\s_\-.]|$)/],
    exclude: [],
  },
  'ATTRI1 / Acte Engagement': {
    ext: null,
    any: ['attri1', 'attri', 'acte engagement', 'acte d engagement',
          'acte dengagement', 'acte d engag', 'acte engag', 'actes engag', 'actes d engag', 'accord-cadre', 'accord cadre'],
    // « AE » et « A_E » (« LT_A_E_Unicancer Lot 3 »)
    regexAny: [/(?:^|[\s_\-\/\\])a[\s_.]?e(?:[\s_\-\.\/\\]|$)/],
    exclude: [],
  },
  'Fiche Contacts': {
    ext: null,
    any: ['contact', 'coordonnee', 'coordonnees', 'annexe 4', 'interlocuteur',
          'fiche contact', 'referent', 'correspondant', 'responsable marche'],
    // « équipe » en mot entier (pas « équipement »)
    regexAny: [/(?:^|[\s_\-])equipe(?:[\s_\-.]|$)/],
    // « Annexe 4 » est la fiche contacts dans certains marchés, le bordereau de prix dans d'autres
    exclude: ['materiovig', 'vigilance', 'bpu', 'bordereau'],
  },
  'DUME': {
    ext: null,
    // Sur le nom du fichier seulement : un DC1 rangé dans un dossier « DUME » n'est pas un DUME
    fileOnly: true,
    any: ['dume', 'document unique marche europeen', 'document unique de marche',
          'formulaire europeen', 'espd'],
    exclude: ['duerp'],
  },
  'KBIS': {
    ext: null,
    any: ['kbis', 'k-bis', 'k.bis', 'extrait kbis', 'registre commerce', 'registre du commerce',
          'extrait du registre', 'extrait registre', '13_kbis', 'extrait d immatriculation',
          'certificate of registration', 'certificate of incorporation', 'company registration',
          'registration extract', 'handelsregister'],
    exclude: [],
  },
  'RIB': {
    ext: null,
    any: ['rib', 'iban', 'releve identite bancaire', 'releve d identite bancaire', 'coordonnees bancaires',
          'bank details', 'references bancaires', 'reference bancaire', 'bank account', 'bankverbindung'],
    exclude: [],
  },
  'Attestation assurance': {
    ext: null,
    any: ['attestation assurance', 'attestation d assurance', 'police assurance', 'responsabilite civile',
          '12_attestation', 'insurance', 'liability', 'e&o', 'glpl',
          'chubb', 'hiscox', 'allianz', 'zurich insurance', 'attestation rcp', 'attestation rc', 'rcp attestation',
          'assurances attestation', 'versicherung', 'rc decennale', 'decennale'],
    regexAny: [/(?:^|[\s_\-])rc ?pro(?:[\s_\-.]|$)/],
    anyName: ['assurance'],
    // Abréviations : « att_assur », « ATT_ASS_RC », « Attest_RC », « Att_RCP »
    regexName: [/(?:^|[\s_\-])rcp(?:[\s_\-.]|$)/, /(?:^|[\s_\-])rc[\s_\-]+(?:20\d\d[\s_\-]+)?(?:axa|allianz|maif|mma|generali|hiscox|chubb)/, /(?:^|[\s_\-])att(?:est)?[\s_\-.]+(?:ass|rc)/,
                /^(?:axa|allianz|maif|mma|generali|hiscox|chubb)[\s_\-].*[\s_\-]rc\./],
    exclude: ['assurance qualite', 'quality assurance', 'assurance maladie'],
  },
  'Attestation fiscale': {
    ext: null,
    // Une liasse fiscale n'est pas une attestation de régularité fiscale (voir « Critères économiques »)
    any: ['attestation fiscal', 'attestations fiscal', 'tax clearance', 'tax and social', 'steuersachen', 'regularite fiscale', 'attestation impots', 'attestation de regularite fiscale',
          'attest impots', 'tax certificate', 'tax compliance', 'dgfip attestation', 'dgfip', 'certificat hacienda', 'agencia tributaria', 'finanzamt'],
    regexName: [/(?:^|[\s_\-])att(?:est)?[\s_\-.]+fisc/, /(?:^|[\s_\-])impots(?:[\s_\-.]|$)/],
    regexAny: [/(?:^|[\s_\-])att[a-z]*[\s_\-.]+(?:de[\s_\-]+)?regul[a-z]*[\s_\-.]+fisc/],
    exclude: ['liasse'],
    excludeOnName: true,
  },
  'Attestation sociale': {
    ext: null,
    any: ['attestation sociale', 'attestations sociales', 'declarations sociales', 'urssaf', 'ursaff', 'ursaf', 'cotisations sociales',
          'social declaration', 'attestation de vigilance', 'attestaion vigilance', 'attestaion de vigilance', 'attestation vigilance',
          'certificat social', 'fiscale et sociale', 'social certificate', 'social contributions', 'tax and social', 'unbedenklichkeitsbescheinigung', 'social security certificate', 'fiscales et sociales', 'certificat securite sociale', 'certificat de securite sociale', 'seguridad social'],
    regexName: [/(?:^|[\s_\-])att(?:est)?[\s_\-.]+(?:soc|vigi)/],
    regexAny: [/(?:^|[^0-9])7[\s_]attestation(?![\s_]*fiscal)/],
    exclude: ['materiovigilance', 'vigilance reporting', 'post market'],
  },
  'Engagement confidentialité': {
    ext: null,
    any: ['confidentialit', 'clause confidentialite', 'non disclosure'],
    // « NDA » en mot entier (pas « mandataire », « correspondant »)
    regexName: [/(?:^|[\s_\-])eng(?:agement)?[\s_\-]+confid/],
    regexAny: [/(?:^|[\s_\-])nda(?:[\s_\-.]|$)/],
    exclude: ['politique de confidentialite', 'politique confidentialite', 'privacy policy'],
  },
  'Marquage CE': {
    ext: null,
    any: ['marquage ce', 'certification ce', 'declaration conformite',
          'declaration de conformite', 'declaration of conformity', 'declaration ce', 'declarations ce',
          'ue de conformite', 'eu declaration', 'konformitaetserklaerung', 'ce declaration', 'doc ue', 'konformitatserklarung',
          '8_marquage', 'certificate mdd', 'certificato', 'marquages ce', 'marquages_ce', 'marquage_ce'],
    regexAny: [/(?:^|[\s_\-])ec declaration/, /(?:^|[\s_\-])(?:ce|ec) certificat/, /certif(?:icat)?(?:e|s)? (?:ce|ec)(?:[\s_\-.]|$)/, /declaration (?:ue|ce|eu)(?: de)? conformite/, /(?:^|[\s_\-])ce (?:mdr|mdd|ivdr)\b/, /\bce[\s_\-]certificat/],
    regexName: [/(?:^|[\s_\-])(?:mdr|ivdr)[\s_\-]+(?:qms[\s_\-]+)?cert/, /^(?!cv[\s_\-]).*[\s_\-]ce\.(?:pdf|zip|p7m)$/, /(?:^|[\s_\-])ce[\s_\-]+(?:marking|\+)/, /^\d+[\s_\-]+ce[\s_\-]/],
    // Certificats ISO et fiche SIREN rangés dans un dossier « Marquages CE et certifications »
    exclude: [/(?:^|\s)iso\s?\d{4,5}(?:\s|$)|(?:^|\s)iso(?:\s|$)|siren|repertoire sirene?/],
    excludeOnName: true,
  },
  'Certifications ISO': {
    ext: null,
    any: ['iso 9001', 'iso 13485', 'iso 14001', 'iso 27001', 'iso 50001', 'certification iso', 'certificat iso', 'iso certificate', 'certificat hds', 'certification hds'],
    regexName: [/(?:^|[\s_\-])iso(?:[\s_\-.]|$)/],
    regexAny: [/(?:^|[\s_\-])iso ?\d{4,5}(?:[\s_\-.:]|$)/, /(?:^|[\s_\-])(?:9001|13485|14001|27001|45001|50001)(?:[\s_\-.:]|$)/],
    exclude: [],
  },
  'Mémoire technique': {
    ext: null,
    // Mémoire ou note technique rédigée pour le marché. Brochures, manuels, fiches produit et
    // documentation générale n'en font pas partie (lecture retenue : celle de l'analyse Claude).
    // « Dossier organisationnel et technique » : le dossier dédié au mémoire dans les RC Unicancer
    any: ['memoire technique', 'memoire tech', 'organisationnel et technique', 'dossier organisationnel'],
    // Les autres formulations ne comptent que dans le nom du fichier : un dossier
    // « Offre organisationnelle et technique » ne prouve pas qu'un mémoire s'y trouve.
    anyName: ['memoir', 'technical memorandum', 'technical memo', 'presentation offre', 'presentation de l offre',
              'dossier technique', 'proposition organisationnelle', 'proposition technique', 'offre technique',
              'dossier organisationnel', 'organisationnel et technique', 'offre organisationnelle',
              'note methodologique', 'note technique', 'methodologie', 'technical proposal', 'technical offer',
              'cadre de reponse', 'technical response', 'reponse technique', 'reponse ao', 'proposition d accompagnement',
              'dossier de reponse', 'presentation technique', 'document technique'],
    regexName: [/(?:^|[\s_\-])mt[\s_\-]/, /(?:^|[\s_\-])mem(?:oire)?[\s_\-]+tech/, /(?:^|[\s_\-])mt[\s_\-]+v\d/, /(?:^|[\s_\-])crt(?:[\s_\-.])/, /(?:^|[\s_\-])mt\.(?:pdf|docx?)$/, /^\d+[\s_\-]+mt[\s_\-]/],
    exclude: ['questionnaire', 'brochure', 'manuel', 'manual', 'datasheet', 'fiche produit', '.xlsx', '.xls', 'annual report', 'rapport annuel'],
    excludeOnName: true,
  },
  'Contrat maintenance': {
    ext: null,
    any: ['contrat maintena', 'contrats maintena', 'contrat type', 'maintenance type',
          'contrat de maintena', 'contrats de maintena', 'contrat de service', 'contrat service', 'contrat sav',
          'service contract', 'maintenance contract', 'service agreement', 'maintenance agreement',
          'offre de maintenance', 'offre maintenance', 'wartungsvertrag',
          'preventive maintenance', 'corrective maintenance', 'maintenance plan',
          'descriptif de lorganisation de la maintenance', '4_maintenance'],
    regexName: [/maint[\s_\-]+contra[ct]/, /(?:contrat|ctr)[\s_\-]+(?:de[\s_\-]+)?(?:maint|entretien)/, /conditions[\s_\-]+de[\s_\-]+maintenance/,
                /contra[ct]t?[\s_\-]+type[\s_\-]+maintenance/, /convention[\s_\-]+de[\s_\-]+service/],
    // Un contrat rangé dans un dossier « Maintenance »
    regexAny: [/maintenance[^\/]*\/[^\/]*contrat[^\/]*$/, /conditions[\s_\-]+generales[\s_\-]+de[\s_\-]+maintenance/],
    // Agrément d'hébergeur de données de santé rangé dans « 4_Maintenance » : pas un contrat
    exclude: ['hebergement de donnees', 'agrement prestation', 'agrement hds', 'assurance securite'],
    excludeOnName: true,
  },
  'Rétroplanning': {
    ext: null,
    any: ['retroplan', 'retroplanning', 'planning', 'retro planning', 'calendrier previsionnel',
          'project timeline', 'gantt', 'project schedule', 'calendrier de deploiement', 'calendrier d intervention', 'calendrier de mise en oeuvre'],
    exclude: ['formation', 'conges'],
    excludeOnName: true,
  },
  'Partenariat': {
    ext: null,
    any: ['partenariat', 'fiche partenariat', 'partenariat scientifique', 'sous traitance',
          'declaration de sous traitance', 'cotraitan', 'co traitan', 'convention groupement',
          'convention de groupement', 'groupement momentane', 'engagement sous traitant', 'partnership', 'consortium', 'subcontract'],
    regexAny: [/(?:^|[\s_\-])dc ?4(?:[\s_\-.]|$)/, /(?:^|[\s_\-])part[a-z]*[\s_\-.]+sc(?:ientifiques?)?(?:[\s_\-.]|$)/],
    exclude: ['rgpd'],
  },
  'Brochures commerciales': {
    ext: null,
    any: ['brochure', 'plaquette', 'catalogue', 'documentation commerciale', 'presentation commerciale',
          'datasheet', 'data sheet', 'fiche produit', 'fiche technique', 'fiches techniques', 'spec sheet', 'docs com', 'flyer', 'leaflet', 'one pager', 'onepager',
          'presentation corporate', 'presentation societe', 'presentation entreprise', 'presentation de la societe',
          'company presentation', 'presentation globale', 'presentation de notre societe', 'presentation generale', 'presentation du cabinet', 'presentation de l entreprise', 'tarif public'],
    // « Plaquette bilan » = comptes annuels présentés par l'expert-comptable, pas une brochure
    exclude: ['catalogue formation', 'catalogue de formation', 'plaquette bilan', 'plaquette comptable', 'plaquette financiere', 'plaquette des comptes', 'plaquette annuelle'],
    excludeOnName: true,
  },
  'Certificats de visites': {
    ext: null,
    any: ['certificat visite', 'certificats visite', 'certificat de visite', 'certificats de visite', 'site visit', '3_certificats_visite', '3_certificat_visite',
          'certificats visites sur site', 'formulaire de visite', 'formulaire visite',
          'visite de fonctionnement', 'visite sur site', 'attestation de visite', 'attestations de visite', 'attestations visite', 'attestation visite'],
    exclude: ['visite medicale'],
  },
  'Documentation politique RSE': {
    ext: null,
    any: ['politique rse', 'documentation rse', 'politique developpement durable',
          'charte rse', 'rapport rse', 'politique ehs', '5_responsabilite',
          'politique environnement', 'engagement rse', 'engagements rse', 'annexe 8', 'annexes rse',
          'developpement durable', 'durable et rse', 'ecovadis',
          'rapport impact', 'politique impact', 'environmental policy', 'sustainability',
          'code of conduct', 'code de conduite', 'net zero', 'bilan carbone',
          'societale et environnementale', 'charte interne societale', 'durabilite', 'rapport esg', 'csr report', 'charte ethique', 'charte_ethique', 'esg report', 'esg politique', 'politique esg'],
    // « … RSE.pdf » hors questionnaire : document RSE libre
    regexName: [/^(?!.*questionnaire)(?:.*[\s_\-])?(?:rse|csr)(?:[\s_\-].*)?\.(?:pdf|docx?|pptx?|zip)$/],
    exclude: ['.xlsx', '.xls'],
    excludeOnName: true,
  },
  'Liste de références': {
    ext: null,
    any: ['reference client', 'references client', 'liste reference', 'liste des reference',
          '6_liste', '7_liste', 'references clcc', 'references of ', 'liste de reference',
          'principales realisations', 'principales prestation', 'prestations realisees',
          'sites equipes', 'reference list', 'customer references', 'reference sites', 'installed base', 'nos clients', 'base installee'],
    regexAny: [/liste[\s_\-]+(?:des?[\s_\-]+)?(?:centres|clients|sites|installations)/],
    anyName: ['references'],
    regexName: [/[\s_\-]ref\.(?:pdf|xlsx?|docx?)$/, /(?:^|[\s_\-])refs(?:[\s_\-.]|$)/, /^\d+[\s_\-]+ref[\s_\-]/, /(?:^|[\s_\-])refs?[\s_\-]+(?:client|ch|chu|clcc|hopit)/],
    exclude: ['bancaire'],
    excludeOnName: true,
  },
  'Management qualité': {
    ext: null,
    any: ['management qualite', 'management de la qualite', '9_management',
          'systeme qualite', 'demarche qualite', 'politique qualite',
          'quality manual', 'quality policy', 'quality management',
          'manuel qualite', 'assurance qualite', 'quality assurance', 'plan qualite', 'qa management', 'quality plan', 'qualiopi', 'organisation qualite', 'organisation_qualite', 'process qualite', 'processus qualite', 'process_qualite'],
    anyName: ['qmm', 'sop qua', 'qualitypolicy', 'qms letter'],
    regexName: [/(?:^|[\s_\-])smq(?:[\s_\-.]|$)/, /(?:^|[\s_\-])paq(?:[\s_\-.]|$)/],
    exclude: [],
  },
  'Modules de formation': {
    ext: null,
    any: ['module formation', 'modules formation', 'modules de formation', 'descriptif formation',
          'plan formation', 'plan de formation', '10_descriptif', 'programme formation',
          'programme de formation', 'declaration formation', 'traininggroups', 'catalogue formation', 'education program', 'training program'],
    // Mot générique : sur le nom du fichier seulement (un dossier « Qualité - Formation » ne suffit pas)
    anyName: ['formation', 'training'],
    regexName: [/(?:^|[\s_\-])form[\s_\-]+modules?/],
    exclude: ['information', 'iso 9001', 'iso 14001', 'iso 27001', 'diplome', 'manuel qualite', 'assurance qualite', 'numero formation'],
    excludeOnName: true,
  },
  'Matériovigilance': {
    ext: null,
    any: ['materiovig', 'matériovig', 'vigilance materiel',
          '11_materio', 'pgq 12', 'post market survaillance', 'post market surveillance',
          'reclamation', 'vigilance reporting', 'field safety', 'fsca', 'vigilance process',
          'vigilance dm', 'vigilance sanitaire'],
    regexName: [/(?:^|[\s_\-])vigilance[\s_\-]+(?:and|et|procedure|dm|dispositif|process|sanitaire|recall)/],
    regexAny: [/(?:materio|reacto)[\s_\-]*(?:reacto[\s_\-]*)?vigilance/],
    exclude: ['urssaf'],
  },
  'Cybersécurité': {
    ext: null,
    any: ['cybersecurite', 'cybersécurité', 'cyber securite', 'securite informatique',
          'conformite cyber', 'norme cyber', 'cyber security', 'cybersecurity',
          'information security', 'securite de l information', 'data security', 'mds2',
          'pgsi', 'pssi', 'securite si', 'politique securite', 'politique de securite', 'securite logiciel', 'product security', 'it security', 'security concept', 'pentest',
          'plan assurance securite', 'plan d assurance securite', 'security white paper', 'securite des systemes d information',
          'platform security', 'plateform security', 'security whitepaper'],
    regexName: [/(?:^|[\s_\-])ssi(?:[\s_\-.]|$)/, /^(?:\d+[\s_\-]+)?cyber[\s_\-.]/,
                // Annexe « A2 – CCTP Sécurité » des marchés d'équipements (questionnaire sécurité du SI)
                /(?:^|[\s_\-])a2[\s_\-]+.{0,30}securite/, /cctp[\s_\-]+securite/, /questionnaire[\s_\-]+(?:de[\s_\-]+)?securite/],
    exclude: [],
  },
  'RC signé': {
    ext: null,
    any: ['reglement consultation', 'reglement de consultation', 'rgc', '11_rgc',
          'rc signe', 'rc date', 'reglement de la consultation'],
    // « 9- RC_RD027.pdf » : RC isolé dans le nom d'un PDF
    regexName: [/^(?!.*(?:^|[\s_\-])att)(?:.*[\s_\-])?rc(?:[\s_\-].*)?\.(?:pdf|p7m)(?:\.p7m)?$/],
    exclude: ['ccap', 'cctp', 'rc pro', 'attestation', 'assurance', 'formulaire', 'visite', 'decennale', 'axa', 'allianz', 'generali'],
    excludeOnName: true,
  },
  'Complément CCAP': {
    ext: null,
    any: ['complement ccap', 'avenant ccap', 'ccap complement', 'modification ccap', 'ccap additif', 'additif ccap', 'additif au ccap', 'ccap_additif',
          'complement au ccap', 'complement du ccap', 'ccap reserves', 'ccap annexe complementaire', 'ccap derogation'],
    regexAny: [/ccap.{0,25}(?:complement|derogation|reserve)/, /(?:complement|derogation|reserve)s?.{0,12}ccap/],
    // Fiche contacts (annexe du CCAP) rangée dans un dossier « Complément »
    exclude: ['fiche contact', 'fiche_contact', 'fiche-contact'],
    excludeOnName: true,
  },
  'Délégation de pouvoir': {
    ext: null,
    any: ['delegation', 'delegation de pouvoir', 'pouvoir signature',
          'procuration', 'habilitation', 'delegat', 'personne habilitee', 'habilite a signer',
          'power of attorney', 'vollmacht', 'signing authority', 'letter of authority', 'board resolution'],
    // « mandat » en mot entier (pas « mandataire »)
    regexAny: [/(?:^|\s)mandat(?:[\s.]|$)/],
    anyName: ['pouvoir'],
    regexName: [/(?:^|[\s_\-])poa(?:[\s_\-.]|$)/, /(?:^|[\s_\-])deleg/],
    exclude: [],
  },
  'Critères économiques': {
    ext: null,
    any: ['critere economique', 'criteres economiques', 'ca annuel', 'chiffre affaire', 'chiffres affaire',
          'bilan financier', 'capacite economique', 'capacites economique', 'economique et financiere', 'capacite financiere',
          'capacite eco fin', 'eco fin', 'consolidated turnover', 'chiffre d affaire', 'chiffres d affaire',
          '03 capacite eco', '04 capacite tech', 'liasse fiscale', 'liasses fiscales', 'chiffres cles', 'comptes annuels', 'turnover',
          'financial statements', 'annual report', 'balance sheet', 'rapport financier', 'comptes consolides', 'audited accounts', 'jahresabschluss', 'rapport annuel', 'attestation ca', 'etats financiers'],
    regexName: [/(?:^|[\s_\-])liasses?(?:[\s_\-.]|$)/, /(?:^|[\s_\-])bilans?(?:[\s_\-.]|$)/, /(?:^|[\s_\-])ca(?:[\s_\-.]|$)/],
    exclude: ['bilan carbone', 'bilan social', 'bilan des formation', 'bilan de formation', 'bilan formation'],
    excludeOnName: true,
  },
};

/** Génère les règles de détection pour les lots dynamiquement */
function buildLotRules(lots) {
  const rules = {};
  for (const lot of lots) {
    const n = lot.num;
    const otherLots = lots.filter(l => l.num !== n);
    const excludeKw = otherLots.flatMap(l => [`lot ${l.num}`, `lot${l.num}`]);
    excludeKw.push('standardis');
    rules[`Lot ${n}`] = {
      ext: ['.xls', '.xlsx', '.pdf'],
      any: [`lot ${n}`, `lot${n}`, `lot_${n}`, `lot-${n}`],
      exclude: excludeKw,
    };
  }
  return rules;
}

// Un mot-clé qui commence par un chiffre (« 3_certificat », numéro de sous-dossier) ne doit pas
// accrocher la fin d'un nombre plus long (« 2023-Certificat »).
const kwCache = new Map();
const dedoubleCache = new Map();
// Lettres doublées ramenées à une seule, des deux côtés de la comparaison :
// « questionaire » = « questionnaire », « assurrance » = « assurance », « planing » = « planning ».
const dedouble = t => {
  let v = dedoubleCache.get(t);
  if (v === undefined) { v = t.replace(/([a-z])\1+/g, '$1'); if (dedoubleCache.size > 20000) dedoubleCache.clear(); dedoubleCache.set(t, v); }
  return v;
};
function kwMatch(texte, kw) {
  let m = kwCache.get(kw);
  if (!m) {
    const n = normPath(kw);
    const debut = /^\d/.test(n), fin = /\d$/.test(n);
    if (debut || fin) {
      // Mot-clé numéroté : « 3_certificat » n'accroche pas « 2023-Certificat » ni « A3 », « annexe 1 » n'accroche pas « annexe 10 »
      m = { rx: new RegExp((debut ? '(?:^|[^0-9a-z])' : '') + n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + (fin ? '(?![0-9])' : '')) };
    } else if (n.length >= 8) {
      m = { n: dedouble(n), souple: true };   // tolère « questionaire », « assurrance »
    } else {
      m = { n };                               // sigles et mots courts : correspondance exacte (« ccap » ≠ « capacité »)
    }
    kwCache.set(kw, m);
  }
  if (m.rx) return m.rx.test(texte);
  return (m.souple ? dedouble(texte) : texte).includes(m.n);
}

/**
 * Détecte les pièces présentes dans une liste de fichiers.
 * Options d'une règle :
 *   any / regexAny        mots-clés / regex cherchés dans le chemin complet (dossiers + nom)
 *   anyName / regexName   mots-clés / regex cherchés dans le nom du fichier uniquement
 *   exclude               mots-clés qui écartent le fichier (chemin, ou nom seul si excludeOnName)
 *   fileOnly              toute la règle ne regarde que le nom du fichier
 */
export function detectDocs(files, lots = []) {
  const allRules = { ...DOC_RULES, ...buildLotRules(lots) };
  // Un dossier qui nomme plusieurs pièces (« 3A_DC1-DC2 ou DUME », « 1_CCAP_Additif_CCTP_RC_signés »)
  // ne dit pas laquelle s'y trouve : il est ignoré, seul le nom du fichier compte alors.
  const sansDossiersMultiples = chemin => {
    const segs = String(chemin || '').split('/');
    if (segs.length < 2) return chemin;
    const nom = segs.pop();
    return [...segs.filter(d => !/dc ?1.*dc ?2|dc ?2.*dc ?1|ccap.*cctp|cctp.*ccap|ccap.*(?:^|[\s_\-])rc(?:[\s_\-]|$)/.test(normPath(d))), nom].join('/');
  };
  const entries = files.map(f => ({
    p: normPath(sansDossiersMultiples(f.path)),
    n: normPath(f.name),
    ext: (f.name.match(/\.[^.]+$/) || [''])[0].toLowerCase(),
  }));

  const result = {};
  for (const [label, rule] of Object.entries(allRules)) {
    const { ext: exts, any: anyKw = [], exclude: exclKw = [], regexAny, fileOnly, excludeOnName, anyName, regexName } = rule;
    result[label] = entries.some(({ p: chemin, n: nom, ext }) => {
      if (exts && !exts.includes(ext)) return false;
      // « Sans objet.txt », « Non applicable.pdf » : le candidat signale qu'il ne fournit pas la pièce
      if (/^(?:sans objet|non applicable|non concerne|neant|n ?\/? ?a)(?:[\s_\-.]|$)/.test(nom)) return false;
      const p = fileOnly ? nom : chemin;
      const cibleExcl = excludeOnName ? nom : p;
      if (exclKw.some(kw => (kw instanceof RegExp ? kw.test(cibleExcl) : kwMatch(cibleExcl, kw)))) return false;
      if (anyKw.some(kw => kwMatch(p, kw))) return true;
      if (regexAny && regexAny.some(rx => rx.test(p))) return true;
      if (anyName && anyName.some(kw => kwMatch(nom, kw))) return true;
      if (regexName && regexName.some(rx => rx.test(nom))) return true;
      return false;
    });
  }
  return result;
}

// ─── Export DOC_RULES pour le CQ ──────────────────────────────────────────────
export { DOC_RULES };

// ─── Import fichier de référence pour contrôle qualité ────────────────────────

/**
 * Parse un fichier Excel de suivi des pièces justificatives (format Unicancer).
 * Structure attendue : row 4 = lots, row 5 = fournisseurs, row 6+ = pièces.
 *
 * @param {Workbook} wb - workbook XLSX
 * @returns {{ refData: { [supplier]: { [piece]: string } }, columns }}
 */
export function parseReferenceFile(wb) {
  const refData = {};
  const pieceLabels = [];
  const columns = [];

  // Détection automatique du format :
  // Format A (accélérateurs) : fournisseurs EN COLONNES, pièces en lignes (row 4=lots, row 5=fournisseurs)
  // Format B (cybersécurité) : fournisseurs EN LIGNES, documents en colonnes (row 3=headers, row 4+=data)
  // Clé : si la première feuille a "Lot" dans les premières cellules, c'est format B (lots en colonnes)
  //        si la colonne A contient beaucoup de noms, c'est format B

  for (const sheetName of wb.SheetNames) {
    const sheet = wb.Sheets[sheetName];
    const raw = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
    if (!raw.length) continue;

    // Les onglets de détail par lot (« Lot_1 »…) ne sont pas des grilles de pièces
    if (wb.SheetNames.length > 1 && /^lot[\s_]*\d+$/i.test(sheetName.trim())) continue;

    // Format A reconnu d'emblée : une ligne porte plusieurs intitulés « Lot N » (fournisseurs en colonnes)
    const formatA = raw.slice(0, 10).some(row => (row || []).filter(v => /^lot\s*\d+/i.test(String(v).trim())).length >= 2);

    // Cherche la ligne d'en-tête : la ligne dont la PREMIÈRE CELLULE contient "Candidat" (pas juste "fournisseur" dans un titre)
    let headerIdx = -1;
    for (let r = 0; !formatA && r < Math.min(raw.length, 10); r++) {
      const row = raw[r];
      if (!row) continue;
      const firstCell = String(row[0] || '').trim().toLowerCase();
      // La première cellule doit être exactement "Candidats" ou "Fournisseurs" (pas un titre long)
      if (/^candidats?$/i.test(firstCell) || /^fournisseurs?$/i.test(firstCell)) {
        headerIdx = r; break;
      }
      // Ou une ligne avec beaucoup de headers courts (pas un titre descriptif)
      const nonEmpty = row.filter(v => String(v || '').trim()).length;
      // (les intitulés doivent être dans les colonnes, et la ligne ne doit pas être une ligne de « Oui / Non »)
      const autres = row.slice(1).map(v => String(v || '').trim()).filter(Boolean);
      if (nonEmpty >= 4 && firstCell.length < 30 && new Set(autres.map(v => v.toLowerCase())).size >= 4
          && autres.some(v => /attestation|document|bpu|ccap|fiche/i.test(v))) {
        headerIdx = r; break;
      }
    }

    if (headerIdx === -1) {
      // Format A : fournisseurs en colonnes (ancien format accélérateurs)
      let lotsRowIdx = -1;
      for (let r = 0; r < Math.min(raw.length, 10); r++) {
        if (raw[r].some(v => /lot\s*\d/i.test(String(v)))) { lotsRowIdx = r; break; }
      }
      if (lotsRowIdx === -1) lotsRowIdx = 4;
      const suppRowIdx = lotsRowIdx + 1;
      const lotsRow = raw[lotsRowIdx] || [];
      const suppRow = raw[suppRowIdx] || [];

      let currentLot = '';
      for (let c = 1; c < suppRow.length; c++) {
        if (lotsRow[c]) currentLot = String(lotsRow[c]);
        const sup = String(suppRow[c] || '').trim();
        if (!sup) continue;
        const lotMatch = currentLot.match(/lot\s*(\d+)/i);
        columns.push({ col: c, lotNum: lotMatch ? parseInt(lotMatch[1]) : 0, supplier: sup });
      }
      for (let r = suppRowIdx + 1; r < raw.length; r++) {
        const label = String(raw[r][0] || '').trim();
        if (!label) continue;
        if (!pieceLabels.includes(label)) pieceLabels.push(label);
        for (const col of columns) {
          const key = normSupName(col.supplier);
          if (!refData[key]) refData[key] = { _supplier: col.supplier };
          // Un fournisseur présent sur plusieurs lots : la pièce est fournie si elle l'est pour au moins un lot
          const val = String(raw[r][col.col] || '').trim();
          const deja = String(refData[key][label] || '').toLowerCase();
          if (!(deja === 'x' || deja.startsWith('oui')) || /^(x|oui)/i.test(val)) refData[key][label] = val;
        }
      }
      continue;
    }

    // Format B : fournisseurs en lignes, documents/lots en colonnes
    const headers = raw[headerIdx];
    const colHeaders = [];
    for (let c = 1; c < headers.length; c++) {
      const h = String(headers[c] || '').trim();
      if (h) colHeaders.push({ col: c, label: h });
    }

    for (let r = headerIdx + 1; r < raw.length; r++) {
      const row = raw[r];
      const sup = String(row[0] || '').trim();
      if (!sup) continue;
      const key = normSupName(sup);
      if (!refData[key]) refData[key] = { _supplier: sup };

      for (const { col, label } of colHeaders) {
        const val = String(row[col] || '').trim();
        if (val) {
          refData[key][label] = val;
          if (!pieceLabels.includes(label)) pieceLabels.push(label);
        }
      }
    }
  }

  return { refData, columns, pieceLabels };
}

/**
 * Compare les résultats de l'annuaire avec le fichier de référence.
 * Retourne les divergences par fournisseur.
 *
 * @param {object[]} annuaireRows - rows de scanAnnuaire
 * @param {object} refData - de parseReferenceFile
 * @param {string[]} docLabels - labels utilisés dans l'annuaire
 * @returns {{ accuracy, matches, mismatches, details[] }}
 */
export function compareAnnuaireWithRef(annuaireRows, refData, docLabels) {
  // La grille de l'acheteur décrit l'offre initiale : une pièce reçue seulement en complément
  // est comparée comme « non fournie ».
  annuaireRows = annuaireRows.map(r => (r._enComplement && r._enComplement.length)
    ? { ...r, ...Object.fromEntries(r._enComplement.map(l => [l, 'non fourni'])) } : r);
  let matches = 0, mismatches = 0;
  const details = [];

  // ── Mapping explicite scan → référence ──
  // Clé = label annuaire (scan), Valeur = liste de labels référence acceptés
  const SCAN_TO_REF = {
    'QT (Annexe 1)':                ['Questionnaire Technique'],
    'QT':                           ['Questionnaire Technique'],
    'BPU (Annexe 5)':               ['BPU mono (excel) Base', 'BPU multi (excel) Base', 'BPU mono (PDF) Base', 'BPU multi (PDF) Base'],
    'BPU':                          ['BPU mono (excel) Base', 'BPU multi (excel) Base', 'BPU mono (PDF) Base', 'BPU multi (PDF) Base', 'BPU signé', 'BPU Excel', 'BPU signe'],
    'Optim. Tarifaire':             [],
    'BPU Chiffrage':                [],
    'Questionnaire RSE':            ['Questionnaire RSE', 'Annexe 8 DD'],
    'Documentation politique RSE':  ['Documentation politique RSE', 'Annexe 8 DD'],
    'CCAP signé':                   ['CCAP daté et signé', 'Complément CCAP daté et signé', 'CCAP signé'],
    'CCTP signé':                   ['CCTP daté et signé', 'CCTP signé'],
    'DC1':                          ['DUME (ou DC1/DC2/DC4)'],
    'DC2':                          ['DUME (ou DC1/DC2/DC4)'],
    'DUME':                         ['DUME (ou DC1/DC2/DC4)'],
    'ATTRI1 / Acte Engagement':     ['Acte d\'engagement base', 'Acte d\'engagement'],
    'Fiche Contacts':               ['Fiche contacts', 'Annexe 4 Fiche contacts', 'Annexe 4'],
    'KBIS':                         ['KBIS', 'Extrait KBIS', 'Extrait KBis'],
    'RIB':                          ['RIB'],
    'Attestation assurance':        ['Attestation assurance', 'Attestation RC PRO', 'Attestation d assurance'],
    'Attestation fiscale':          ['Attestation de régularité fiscale', 'Attestation fiscale', 'regularite fiscale'],
    'Attestation sociale':          ['Attestation déclarations sociales', 'Attestation URSSAF', 'URSSAF'],
    'Engagement confidentialité':   ['Engagement de confidentialité', 'Annexe 10 Engagement de confidentialité', 'Engagement de confidentialite'],
    'Marquage CE':                  ['Marquage CE base (MDR)'],
    'Certifications ISO':           ['Certifications ISO'],
    'Mémoire technique':            ['Fiches ou Mémoires techniques', 'Mémoire technique'],
    'Contrat maintenance':          ['Contrats de maintenance type'],
    'Rétroplanning':                ['Rétroplanning'],
    'Partenariat':                  ['Fiche partenariat'],
    'Brochures commerciales':       ['Brochures commerciales'],
    'Certificats de visites':       ['Certificats de visites'],
    'Liste de références':          ['Liste de références clients'],
    'Management qualité':           ['Descriptif du management de la qualité'],
    'Modules de formation':         ['Descriptif des modules de formation'],
    'Matériovigilance':             ['Procédure de Matériovigilance'],
    'Cybersécurité':                ['Documentation de conformité Cybersécurité'],
    'RC signé':                     ['RC daté et signé', 'RGC signé', 'RGC signe'],
    'Complément CCAP':              ['Complément CCAP daté et signé'],
    'Délégation de pouvoir':        ['Délégation de pouvoir de signature'],
    'Critères économiques':         ['Critères économiques'],
  };

  // Pour DC1/DC2 → DUME : un seul match suffit (évite les doublons)
  const dumeMatchedPerSup = new Set();

  for (const row of annuaireRows) {
    const supName = row['Nom fournisseur'];
    const supNorm = normSupName(supName);

    // Find matching ref entry (fuzzy)
    const refKey = Object.keys(refData).find(rk => {
      if (rk.startsWith('_')) return false;
      return rk === supNorm || rk.includes(supNorm) || supNorm.includes(rk) ||
        rk.split(' ').filter(w => w.length > 2).some(w => supNorm.includes(w));
    });
    if (!refKey) continue;

    const ref = refData[refKey];

    for (const label of docLabels) {
      const scanVal = row[label];
      if (scanVal === undefined) continue;
      const scanPresent = scanVal === 'x' || (scanVal && scanVal !== 'non fourni' && scanVal !== '—' && scanVal !== 'vide');

      // Utilise le mapping explicite d'abord
      const mappedRefLabels = SCAN_TO_REF[label];
      if (mappedRefLabels !== undefined) {
        if (mappedRefLabels.length === 0) continue; // pas de correspondance dans la réf

        // Pour DUME : DC1 et DC2 pointent vers le même champ ref, ne compter qu'une fois
        const isDumeField = mappedRefLabels.includes('DUME (ou DC1/DC2/DC4)');
        if (isDumeField) {
          const dumeKey = supNorm + '|DUME';
          if (dumeMatchedPerSup.has(dumeKey)) continue;
          dumeMatchedPerSup.add(dumeKey);
          // Pour DUME, on vérifie DC1 OR DC2 OR DUME dans le scan
          const dc1 = row['DC1'], dc2 = row['DC2'], dume = row['DUME'];
          const anyPresent = [dc1, dc2, dume].some(v =>
            v === 'x' || (v && v !== 'non fourni' && v !== '—' && v !== 'vide'));
          const refEntry = Object.entries(ref).find(([k]) =>
            mappedRefLabels.some(ml => normPath(k).includes(normPath(ml)))
          );
          if (!refEntry) continue;
          const refVal = String(refEntry[1]).toLowerCase().trim();
          const refPresent = refVal === 'x' || refVal.startsWith('oui');
          const refAbsent = refVal === 'non';
          if (!refPresent && !refAbsent) continue;
          if (anyPresent === refPresent) { matches++; }
          else {
            mismatches++;
            // Diagnostic DUME
            const dumeRule = DOC_RULES['DUME'] || {};
            const dc1Rule = DOC_RULES['DC1'] || {};
            const dc2Rule = DOC_RULES['DC2'] || {};
            const allKw = [...(dumeRule.any || []), ...(dc1Rule.any || []), ...(dc2Rule.any || [])];
            details.push({
              supplier: supName, piece: 'DC1/DC2/DUME', refPiece: refEntry[0],
              scanValue: anyPresent ? 'x' : 'non fourni', refValue: refEntry[1],
              type: anyPresent ? 'Faux positif' : 'Non détecté',
              diag: {
                rule: 'DOC_RULES[DUME] + DOC_RULES[DC1] + DOC_RULES[DC2]',
                keywords: allKw.join(', '),
                scanCols: `DC1=${dc1||''}, DC2=${dc2||''}, DUME=${dume||''}`,
                mapping: 'DC1/DC2/DUME → ' + mappedRefLabels.join(' | '),
                hint: anyPresent
                  ? 'Le scan détecte un fichier mais la réf dit Non — vérifier si le fichier est vraiment un DUME/DC1/DC2'
                  : 'Aucun fichier matché par les keywords — vérifier le nom des fichiers du fournisseur (noms cryptés ? sous-dossiers non scannés ?)',
              },
            });
          }
          continue;
        }

        // Match normal avec mapping explicite
        // Quand plusieurs colonnes réf matchent (ex: BPU mono + multi),
        // on considère le document présent si AU MOINS UNE colonne réf = Oui
        const refEntries = Object.entries(ref).filter(([k]) => {
          if (k.startsWith('_')) return false;
          // Exclure les champs groupés (contenant ";") pour éviter les faux matchs
          if (k.includes(';')) return false;
          return mappedRefLabels.some(ml => normPath(k).includes(normPath(ml)));
        });
        if (!refEntries.length) continue;
        const isPresent = v => { const s = String(v).toLowerCase().trim(); return s === 'x' || s.startsWith('oui'); };
        const anyRefOui = refEntries.some(([, v]) => isPresent(v));
        const anyRefNon = refEntries.some(([, v]) => String(v).toLowerCase().trim() === 'non');
        const refPresent = anyRefOui;
        if (!anyRefOui && !anyRefNon) continue;
        const refEntry = refEntries.find(([, v]) => isPresent(v)) || refEntries[0];

        if (scanPresent === refPresent) { matches++; }
        else {
          mismatches++;
          // Diagnostic pour chaque divergence — cherche la règle par nom exact ou partiel
          const docRule = DOC_RULES[label]
            || Object.entries(DOC_RULES).find(([k]) => k.startsWith(label) || label.startsWith(k))?.[1]
            || {};
          details.push({
            supplier: supName, piece: label, refPiece: refEntry[0],
            scanValue: scanVal, refValue: refEntry[1],
            type: scanPresent ? 'Faux positif' : 'Non détecté',
            diag: {
              rule: `DOC_RULES['${label}']`,
              keywords: (docRule.any || []).join(', '),
              extensions: docRule.ext ? docRule.ext.join(', ') : 'toutes',
              excludeKw: (docRule.exclude || []).join(', ') || 'aucun',
              mapping: label + ' → ' + mappedRefLabels.join(' | '),
              refAllCols: refEntries.map(([k, v]) => `${k}=${v}`).join('; '),
              hint: scanPresent
                ? 'Le scan trouve un fichier correspondant aux keywords mais la réf dit Non — faux positif possible si le keyword est trop large'
                : 'Aucun fichier ne matche les keywords — vérifier : (1) le fichier existe ? (2) son nom contient-il un keyword ? (3) est-il dans un sous-dossier exclu ?',
            },
          });
        }
        continue;
      }

      // Fallback : fuzzy matching pour les colonnes sans mapping explicite
      // EXCLURE les colonnes dynamiques (Lot N, AE Lot N, Lots positionnés) du fuzzy
      if (/^(Lot \d|AE Lot \d|Lots positionnés)/i.test(label)) continue;

      // Cherche dans la réf une colonne dont le label contient les mêmes mots significatifs
      const normLabel = normPath(label);
      const labelWords = normLabel.split(' ').filter(w => w.length > 2);
      if (labelWords.length === 0) continue;

      const refEntry = Object.entries(ref).find(([k]) => {
        if (k.startsWith('_')) return false;
        // Exclure les colonnes lot de la réf du fuzzy
        if (/^lot\s*\d/i.test(k)) return false;
        const nk = normPath(k);
        // Match exact ou inclusion
        if (nk === normLabel || nk.includes(normLabel) || normLabel.includes(nk)) return true;
        // Match par mots significatifs (au moins 60% des mots communs)
        const refWords = nk.split(' ').filter(w => w.length > 2);
        const common = labelWords.filter(w => refWords.some(rw => rw.includes(w) || w.includes(rw)));
        return common.length >= Math.ceil(labelWords.length * 0.6);
      });

      if (!refEntry) continue;
      const refVal = String(refEntry[1]).toLowerCase();
      const refPresent = refVal === 'x' || refVal.startsWith('oui');
      const refAbsent = refVal === 'non' || refVal === '';
      if (!refPresent && !refAbsent) continue;

      if (scanPresent === refPresent) { matches++; }
      else {
        mismatches++;
        const docRule = DOC_RULES[label]
          || Object.entries(DOC_RULES).find(([k]) => k.startsWith(label) || label.startsWith(k))?.[1]
          || {};
        details.push({
          supplier: supName, piece: label, refPiece: refEntry[0],
          scanValue: scanVal, refValue: refEntry[1],
          type: scanPresent ? 'Faux positif' : 'Non détecté',
          diag: {
            rule: `DOC_RULES['${label}'] (fuzzy)`,
            keywords: (docRule.any || []).join(', '),
            extensions: docRule.ext ? docRule.ext.join(', ') : 'toutes',
            excludeKw: (docRule.exclude || []).join(', ') || 'aucun',
            mapping: label + ' ≈ ' + refEntry[0] + ' (fuzzy)',
            refAllCols: `${refEntry[0]}=${refEntry[1]}`,
            hint: scanPresent
              ? 'Le scan trouve un fichier mais la réf dit Non (matching fuzzy)'
              : 'Aucun fichier matché — le mapping est approximatif, vérifier manuellement',
          },
        });
      }
    }
  }

  const total = matches + mismatches;
  return {
    matches, mismatches, total,
    accuracy: total > 0 ? Math.round(matches / total * 100) : 0,
    details,
  };
}

// ─── Scan annuaire ────────────────────────────────────────────────────────────

/**
 * Scanne un dossier AO et construit l'annuaire des fournisseurs.
 * @param {FileSystemDirectoryHandle} rootHandle
 * @param {object} config - analyseConfig du marché
 * @param {function} onProgress - callback (message)
 * @returns {Promise<{ rows: object[], warning: string }>}
 */
export async function scanAnnuaire(rootHandle, config, onProgress = () => {}) {
  // Rangements atypiques (dossier « Régularisation », pièces posées à la racine d'un lot,
  // nom de candidat mal orthographié) : l'analyse porte sur une arborescence normalisée.
  rootHandle = (await arborescenceNormalisee(rootHandle)).racine;
  // ── Auto-descente : détecte les dossiers intermédiaires (wrappers) ──
  // Un wrapper = un dossier qui ne contient QUE des sous-dossiers (pas de fichiers
  // exploitables) ET dont les sous-dossiers eux-mêmes ne contiennent que des sous-dossiers
  // (pas le profil d'un fournisseur qui aurait des fichiers dedans).
  // Un fournisseur unique = un dossier qui contient des fichiers ou dont le sous-dossier
  // contient directement des fichiers → on ne descend PAS.
  let effectiveRoot = rootHandle;
  for (let depth = 0; depth < 3; depth++) {
    const entries = [];
    for await (const [name, handle] of effectiveRoot.entries()) {
      if (name.startsWith('.') || name.startsWith('~')) continue;
      entries.push({ name, handle, kind: handle.kind });
    }
    const dirs = entries.filter(e => e.kind === 'directory');
    const files = entries.filter(e => e.kind === 'file');

    // Si aucun sous-dossier → c'est le bon niveau
    if (dirs.length === 0) break;

    // Si plusieurs sous-dossiers → c'est le niveau fournisseurs, on reste
    if (dirs.length > 1) break;

    // Un seul sous-dossier → regarder ce qu'il contient pour décider
    const singleDir = dirs[0];
    let innerDirs = 0, innerFiles = 0;
    for await (const [innerName, innerHandle] of singleDir.handle.entries()) {
      if (innerName.startsWith('.') || innerName.startsWith('~')) continue;
      if (innerHandle.kind === 'directory') innerDirs++;
      else innerFiles++;
    }

    // Le sous-dossier contient PLUS d'éléments que le dossier actuel → c'est un wrapper
    // Ex: racine a 1 dossier + 1 fichier xlsx, mais le sous-dossier a 33 dossiers fournisseurs
    if (innerDirs > 1) {
      onProgress(`Descente dans ${singleDir.name}/...`);
      effectiveRoot = singleDir.handle;
    } else if (innerDirs === 0 && innerFiles > 0) {
      // Le sous-dossier unique ne contient que des fichiers → fournisseur unique → rester
      break;
    } else if (innerDirs === 1 && innerFiles > 0) {
      // 1 sous-dossier + fichiers → ambigu, on reste (fournisseur avec sous-dossier)
      break;
    } else {
      // innerDirs <= 1 et innerFiles === 0 → descendre quand même
      onProgress(`Descente dans ${singleDir.name}/...`);
      effectiveRoot = singleDir.handle;
    }
  }
  rootHandle = effectiveRoot;

  let { lots = [], docLabels = [], bpuReq = {} } = config;
  // Lots / labels auto-détectés si absents du config (mode default)
  const autoLots = new Set();
  const autoMode = lots.length === 0;
  const val = b => b ? 'x' : '';

  const supInfo = {};
  const ensure = (norm, display) => {
    const nonConforme = /[\s\-_]*\(?\s*(?:non[\s\-_]*conformes?|rejet[ée]e?s?|[ée]cart[ée]e?s?)\s*\)?\s*$/i.test(String(display || ''));
    if (supInfo[norm] && nonConforme) supInfo[norm].nonConforme = true;
    if (!supInfo[norm]) supInfo[norm] = {
      displayName: String(display || '').replace(/[\s\-_]*\(?\s*(?:non[\s\-_]*conformes?|rejet[ée]e?s?|[ée]cart[ée]e?s?)\s*\)?\s*$/i, '').trim(), nonConforme, lots: new Set(),
      hasQT: false, hasBpu: false, hasOptim: false, hasRse: false, hasChiffrage: false,
      bpuMissing: {},
    };
  };

  let warning = '';

  // ── Helpers de traitement réutilisables (std + per-supplier) ──
  const isNum = v => {
    if (v == null || v === '') return false;
    if (typeof v === 'number') return Number.isFinite(v);
    const s = String(v).replace(/\s/g, '').replace(',', '.').replace(/[€%]/g, '');
    return !Number.isNaN(parseFloat(s)) && Number.isFinite(parseFloat(s));
  };
  function processBpuWb(wb, n, fileName = '') {
    ensure(n, n);
    supInfo[n].hasBpu = true;
    if (!supInfo[n].lotStatus) supInfo[n].lotStatus = {};
    // Classeur sans onglet « Lot N » : le lot peut être écrit en tête de la feuille de prix
    // (« Lot 13 : Solutions d'intelligence artificielle ») ou dans le nom du fichier.
    let lotDeduit = 0, feuilleDeduite = null;
    if (autoMode && !wb.SheetNames.some(x => /lot\s*\d+/i.test(x))) {
      feuilleDeduite = wb.SheetNames.find(x => !/optim|guide|remise|notice|lisez/i.test(x)) || null;
      if (feuilleDeduite) {
        const tete = XLSX.utils.sheet_to_json(wb.Sheets[feuilleDeduite], { header: 1, defval: '' }).slice(0, 20);
        for (const row of tete) {
          const c = (row || []).find(v => typeof v === 'string' && /^\s*lot\s*(?:n[°o]\s*)?\d{1,2}\s*(?:[:\-–—]|$)/i.test(v));
          if (c) { lotDeduit = parseInt(c.match(/\d+/)[0], 10); break; }
        }
        if (!lotDeduit) {
          const m = String(fileName).match(/lots?[\s_\-]*(?:n[°o]\s*)?(\d{1,2})(?!\d)/i) || String(fileName).match(/(?:^|[\s_\-])L0?(\d{1,2})(?=[\s_\-.])/);
          if (m) lotDeduit = parseInt(m[1], 10);
        }
      }
    }
    for (const s of wb.SheetNames) {
      if (/optim/i.test(s)) {
        const rawSheet = XLSX.utils.sheet_to_json(wb.Sheets[s], { header: 1, defval: '' });
        const hasContent = rawSheet.slice(1).some(r => r.slice(1).some(v => isRealVal(v)));
        supInfo[n].hasOptim = true;
        supInfo[n].optimFilled = hasContent;
        continue;
      }
      let lotNum = 0;
      const autoMatch = s.match(/lot\s*(\d+)/i);
      if (autoMode && autoMatch) {
        lotNum = parseInt(autoMatch[1], 10);
        autoLots.add(lotNum);
      } else if (lotDeduit && s === feuilleDeduite) {
        lotNum = lotDeduit;
        autoLots.add(lotNum);
      } else {
        for (const lot of lots) {
          if (new RegExp(`lot\\s*${lot.num}`, 'i').test(s)) { lotNum = lot.num; break; }
        }
      }
      if (!lotNum) continue;
      const rawSheet = XLSX.utils.sheet_to_json(wb.Sheets[s], { header: 1, defval: '' });
      // Garde toutes les lignes qui ont au moins une cellule non vide (pas juste colonne A,
      // car les cellules fusionnées laissent la colonne A vide pour les sous-lignes)
      const dataRows = rawSheet.slice(1).filter(r =>
        r.some(v => String(v || '').trim() !== '')
      );
      const reqCols = bpuReq[lotNum] || [];
      // Détecte les colonnes "template" pré-remplies (ex: TVA 20%)
      // On identifie la ligne d'en-tête pour repérer les colonnes TVA
      const headerRow = rawSheet.find(r => r.some(v => /tva/i.test(String(v || ''))));
      const templateCols = new Set();
      if (headerRow) {
        for (let c = 0; c < headerRow.length; c++) {
          if (/tva/i.test(String(headerRow[c] || ''))) templateCols.add(c);
        }
      }
      let totalLines = dataRows.length;
      let filledLines = 0;
      const missing = [];
      for (const { col, name: colName } of reqCols) {
        const filled = dataRows.filter(r => isRealVal(r[col])).length;
        if (filled === 0) missing.push(colName);
      }
      for (const r of dataRows) {
        const isFilled = reqCols.length
          ? reqCols.some(({ col }) => isRealVal(r[col]))
          : r.slice(1).some((v, i) => !templateCols.has(i + 1) && isNum(v));
        if (isFilled) filledLines++;
      }
      // Sans colonnes obligatoires déclarées : on ne compte que les vraies lignes d'article, c'est-à-dire
      // celles qui portent un prix ou au moins trois libellés courts (référence, désignation, référence
      // commerciale…). Titres de rubrique, consignes et lignes vides du modèle ne comptent pas.
      let articlesSansPrix = 0;
      if (!reqCols.length) {
        for (const r of dataRows) {
          if (r.slice(1).some((v, i) => !templateCols.has(i + 1) && isNum(v))) continue;
          // Réponse en toutes lettres du candidat : la ligne est renseignée, ce n'est pas un prix manquant
          if (r.some(v => /inclus|offert|gratuit|compris|sans surco[uû]t|non disponible|sur devis|voir ci|sans objet|n[ée]ant|non concern|non applicable/i.test(String(v ?? '')))) { filledLines++; continue; }
          // Ligne d'en-tête répétée au fil de la feuille (« Coût HT | Taux de remise | TVA… ») : pas un article
          if (r.filter(v => typeof v === 'string' && v.length <= 60 && !/^\s*\d/.test(v) && /prix|co[uû]t|tarif|montant|remise|\btva\b|r[ée]f[ée]rence|d[ée]signation|quantit|unit[ée]|\bht\b|\bttc\b/i.test(v)).length >= 3) continue;
          const libelles = r.filter(v => { const t = String(v ?? '').trim(); return t && !isNum(v) && t.length <= 120; });
          if (libelles.length >= 3) articlesSansPrix++;
        }
        totalLines = filledLines + articlesSansPrix;
      }
      let status;
      if (totalLines === 0 || filledLines === 0) status = 'vide';
      // Avec des colonnes obligatoires déclarées : toute ligne incomplète compte. Sinon : au moins trois
      // lignes d'article sans prix, représentant 10 % des articles ou plus.
      else if (reqCols.length ? (filledLines < totalLines || missing.length > 0)
        : (articlesSansPrix >= 3 && articlesSansPrix / totalLines >= 0.1)) status = 'partiel';
      else status = 'rempli';
      // Plusieurs bordereaux pour un même lot (variantes, un fichier par produit) : on garde le plus rempli
      const prec = supInfo[n].lotStatus[lotNum];
      if (prec && (prec.filledLines || 0) >= filledLines) continue;
      supInfo[n].lotStatus[lotNum] = { status, filledLines, totalLines, missing };
      if (status !== 'vide') supInfo[n].lots.add(lotNum);
      if (missing.length) supInfo[n].bpuMissing[lotNum] = missing; else delete supInfo[n].bpuMissing[lotNum];
    }
  }

  const stdHandle = await findStdDir(rootHandle);
  if (stdHandle) {
    // QT
    onProgress('Lecture QT standardisés…');
    const qtDir = await findSubdirByName(stdHandle, 'QT') ?? stdHandle;
    for await (const [name, handle] of qtDir.entries()) {
      if (handle.kind !== 'file' || !/\.xlsx$/i.test(name) || name.startsWith('~')) continue;
      if (!/_qt_standardis/i.test(name)) continue;
      const display = name.replace(/_QT_standardis[eé]\.xlsx$/i, '').trim();
      const n = normSupName(display);
      ensure(n, display);
      try {
        const wb = await readXlsxHandle(handle);
        wb.SheetNames.forEach(s => {
          for (const lot of lots) {
            if (new RegExp(`lot\\s*${lot.num}`, 'i').test(s)) supInfo[n].lots.add(lot.num);
          }
        });
        supInfo[n].hasQT = true;
      } catch {}
    }

    // BPU — on délègue à processBpuWb (réutilisé en mode fallback)
    onProgress('Lecture BPU standardisés…');
    const bpuDir = await findSubdirByName(stdHandle, 'BPU');
    if (bpuDir) {
      for await (const [name, handle] of bpuDir.entries()) {
        if (handle.kind !== 'file' || !/\.xlsx$/i.test(name) || name.startsWith('~')) continue;
        const display = name.replace(/_BPU_standardis[eé]\.xlsx$/i, '').trim();
        const n = normSupName(display);
        ensure(n, display);
        try { processBpuWb(await readXlsxHandle(handle), n); } catch {}
      }
    }

    // RSE
    onProgress('Lecture RSE standardisés…');
    const rseDir = await findSubdirByName(stdHandle, 'RSE');
    if (rseDir) {
      for await (const [name, handle] of rseDir.entries()) {
        if (handle.kind !== 'file' || !/\.xlsx$/i.test(name) || name.startsWith('~')) continue;
        const display = name.replace(/_RSE_standardis[eé]\.xlsx$/i, '').trim();
        const n = normSupName(display);
        ensure(n, display);
        supInfo[n].hasRse = true;
      }
    }

    // Chiffrage
    onProgress('Lecture Chiffrage standardisés…');
    const chifDir = await findSubdirByName(stdHandle, 'Chiffrage');
    if (chifDir) {
      for await (const [name, handle] of chifDir.entries()) {
        if (handle.kind !== 'file' || !/\.xlsx$/i.test(name) || name.startsWith('~')) continue;
        const display = name.replace(/_Chiffrage_standardis[eé]\.xlsx$/i, '').trim();
        const n = normSupName(display);
        ensure(n, display);
        supInfo[n].hasChiffrage = true;
      }
    }
  }

  // ── Fallback : scan récursif et classification par nom de fichier ──
  // Couvre les structures DCE brutes (Reponses AO/Fournisseur/.../BPU Lot 1.xls)
  // ou dossier de templates au root.
  onProgress('Scan dossiers fournisseur…');
  const SKIP_FALLBACK = new Set(['standardises', 'compilation', '__pycache__',
    'consignes', 'instructions', 'template', 'modele', 'modeles']);

  function classifyAndProcess(file, supplierName) {
    const lower = file.name.toLowerCase();
    if (/standardis/i.test(lower)) return; // déjà traité
    const isBpu = /bpu|annexe.?5|bordereau|borderau|prix|tarif|price.?schedule|unit.?price|annexe.financi/i.test(lower) && !/chiffrage|mission.type|estimatif/i.test(lower);
    // « Annexe 3 CCTP Rétroplanning » n'est pas un chiffrage
    const isChiffrage = /chiffrage|annexe.?3|mission.type|simulation/i.test(lower) && !/planning|question+aire|(?:^|[\s_\-])qt(?:[\s_\-.])|chiffres?.cl/i.test(lower);
    // RSE : mot entier (pas « bourse », « reverse »), y compris dans le nom des dossiers parents
    const chemin = String(file.path || file.name).toLowerCase();
    const isRse = /(?:^|[^a-z])(?:q?rse|csr)(?:[^a-z]|$)|durable|environn|developpement.durable/i.test(chemin);
    const isQt = /(?:^|[\s_\-])qtl?(?:[\s_\-.]|$)|question+aire.?tech|annexe.?1(?:[^0-9]|$)|cadre.(?:de.)?r[eé]ponse/i.test(lower)
      || (/question+aire/i.test(lower) && !isRse);
    // Réponse technique hors modèle Unicancer : classeur dont le nom annonce une synthèse ou une réponse technique
    const isQtHorsModele = !isQt && !isBpu && !isRse && /synth.{1,8}se.{0,4}technique|r[eé]ponse.{0,4}technique|offre.{0,4}technique|caract[eé]ristiques?.{0,4}techniques?|sp[eé]cifications?.{0,4}techniques?/i.test(lower);
    if (isQtHorsModele) { const n0 = normSupName(supplierName); ensure(n0, supplierName); supInfo[n0].qtHorsModele ??= file.name; }
    if (!isBpu && !isChiffrage && !isQt && !isRse) return;
    return (async () => {
      const norm = normSupName(supplierName);
      ensure(norm, supplierName);
      try {
        const wb = await readXlsxHandle(file.handle);
        // Tous les bordereaux sont lus : un fournisseur peut remettre un fichier par lot
        if (isBpu) processBpuWb(wb, norm, file.name);
        // Complément : si le nom du fichier BPU contient un lot mais que processBpuWb
        // n'a rien trouvé (feuilles sans "Lot N"), on déduit du nom de fichier
        if (isBpu && supInfo[norm].lots.size === 0) {
          const fileNameLots = [...lower.matchAll(/lot\s*(\d+)/gi)];
          for (const m of fileNameLots) {
            const lotNum = parseInt(m[1], 10);
            if (autoMode) autoLots.add(lotNum);
            supInfo[norm].lots.add(lotNum);
          }
        }
        if (isChiffrage) supInfo[norm].hasChiffrage = true;
        if (isQt) supInfo[norm].hasQT = true;
        if (isRse) supInfo[norm].hasRse = true;
      } catch (e) {
        console.warn(`[classifyAndProcess] Erreur lecture ${file.name}:`, e);
        // Fallback BPU : si le fichier n'a pas pu être lu mais que le nom contient un lot,
        // on positionne quand même le fournisseur sur ce lot
        if (isBpu) {
          supInfo[norm].hasBpu = true;
          const lotMatches = lower.matchAll(/lot\s*(\d+)/gi);
          for (const m of lotMatches) {
            const lotNum = parseInt(m[1], 10);
            if (autoMode) autoLots.add(lotNum);
            supInfo[norm].lots.add(lotNum);
            if (!supInfo[norm].lotStatus) supInfo[norm].lotStatus = {};
            if (!supInfo[norm].lotStatus[lotNum]) {
              supInfo[norm].lotStatus[lotNum] = { status: 'x (nom fichier)', filledLines: 0, totalLines: 0, missing: [] };
            }
          }
        }
      }
    })();
  }

  // Cas 1 : sous-dossiers fournisseur (chacun = un fournisseur)
  // Si les sous-dossiers sont des lots (Lot1/, Lot2/…), on descend d'un niveau
  // pour trouver les vrais dossiers fournisseurs à l'intérieur de chaque lot.
  const rootSubdirs = await getSubdirs(rootHandle);
  const isLotDir = (name) => /^lot\s*\d+$/i.test(name.trim());
  const hasLotStructure = rootSubdirs.some(s => isLotDir(s.name));

  let supplierFolders = []; // { dirName, dirHandle }
  // Suivi ATTRI1/AE par lot et par fournisseur
  const attriByLot = {}; // { normSupName: { lotNum: boolean } }
  const attriExplicite = {}; // { normSupName: Set<lotNum> } — AE dont le nom cite le lot
  if (hasLotStructure) {
    for (const { name: lotName, handle: lotHandle } of rootSubdirs) {
      if (!isLotDir(lotName) && SKIP_FALLBACK.has(normSupName(lotName))) continue;
      if (isLotDir(lotName)) {
        const lotMatch = lotName.match(/lot\s*(\d+)/i);
        const lotNum = lotMatch ? parseInt(lotMatch[1], 10) : null;
        if (lotNum) autoLots.add(lotNum);
        const lotSubdirs = await getSubdirs(lotHandle);
        for (const { name, handle } of lotSubdirs) {
          if (SKIP_FALLBACK.has(normSupName(name))) continue;
          // Ignore les dossiers "mise au point" / "documents complémentaires"
          if (/mise au point/i.test(name)) continue;
          // Détecte les dossiers "complément" → rattache au fournisseur de base
          const compBase = extractComplementBase(name);
          const effectiveName = compBase || name;
          supplierFolders.push({ dirName: effectiveName, dirHandle: handle });
          // Positionnement par lot : le fournisseur est dans ce dossier de lot
          if (lotNum) {
            const sn = normSupName(effectiveName);
            const display = effectiveName.replace(/\s+(ok|OK|valid[eé])\s*$/i, '').trim();
            ensure(sn, display);
            supInfo[sn].lots.add(lotNum);
            // AE par lot : détection initiale dans le dossier lot (sera complétée plus tard)
            if (!attriByLot[sn]) attriByLot[sn] = {};
          }
        }
      } else {
        supplierFolders.push({ dirName: extractComplementBase(lotName) || lotName, dirHandle: lotHandle });
      }
    }
    // Dédoublonne par nom de fournisseur (même fournisseur dans plusieurs lots)
    const seen = new Map();
    for (const sf of supplierFolders) {
      const key = normSupName(sf.dirName);
      if (!seen.has(key)) seen.set(key, []);
      seen.get(key).push(sf);
    }
    // Tous les dossiers d'un fournisseur sont lus (un par lot, plus ses compléments, lus en dernier) :
    // ne garder que le premier laissait de côté les bordereaux rangés dans les autres lots.
    supplierFolders = [];
    for (const [, entries] of seen) {
      const tries = [...entries].sort((a, b) => (/^compl/i.test(a.dirHandle?.name || '') ? 1 : 0) - (/^compl/i.test(b.dirHandle?.name || '') ? 1 : 0));
      supplierFolders.push(...tries);
    }
  } else {
    supplierFolders = rootSubdirs
      .filter(s => !SKIP_FALLBACK.has(normSupName(s.name)))
      .map(s => {
        const compBase = extractComplementBase(s.name);
        return { dirName: compBase || s.name, dirHandle: s.handle };
      });
  }

  let processedAny = false;
  let rang = 0;
  for (const { dirName, dirHandle } of supplierFolders) {
    const norm = normSupName(dirName);
    if (SKIP_FALLBACK.has(norm)) continue;
    onProgress(`Lecture des classeurs — ${++rang}/${supplierFolders.length} — ${dirName}`);
    const files = await getAllFiles(dirHandle);
    // Lots découverts dans le rangement du fournisseur : sous-dossier « Lot 13_… », « LOT 1 et 3 »
    // (le fournisseur est alors positionné sur ce lot) ou acte d'engagement nommant le lot.
    if (autoMode) {
      const nums = t => (t.match(/\d+/g) || []).map(x => parseInt(x, 10)).filter(x => x > 0 && x < 100);
      const parDossier = new Set(), parAe = new Set();
      for (const f of files) {
        const segs = String(f.path || f.name).split('/'); const nom = segs.pop();
        for (const seg of segs) {
          const m = seg.match(/^\s*lots?[\s_\-]*(?:n[°o]\s*)?(\d+(?:\s*(?:,|et|&|\+)\s*\d+)*)(?!\d)/i);
          if (m) nums(m[1]).forEach(x => parDossier.add(x));
        }
        if (/acte.{0,5}engagement|(?:^|[\s_\-])(?:ae|attri\s*1?)(?:[\s_\-.]|$)/i.test(nom)) {
          for (const m of nom.matchAll(/(?:^|[\s_\-])lots?[\s_\-]*(?:n[°o]\s*)?(\d+(?:\s*(?:,|et|&|\+)\s*\d+)*)(?!\d)/gi)) nums(m[1]).forEach(x => parAe.add(x));
        }
      }
      // Repli : numéro de lot abrégé dans les noms de fichiers (« PPE047_L13_Fournisseur_… »),
      // retenu seulement s'il revient dans au moins trois fichiers.
      if (!parDossier.size && !parAe.size) {
        const vus = {};
        for (const f of files) for (const m of f.name.matchAll(/(?:^|[\s_\-])L0?(\d{1,2})(?=[\s_\-.])/g)) vus[m[1]] = (vus[m[1]] || 0) + 1;
        for (const [x, c] of Object.entries(vus)) if (c >= 3) nums(x).forEach(v => parDossier.add(v));
      }
      if (parDossier.size || parAe.size) {
        ensure(norm, dirName.replace(/\s+(ok|OK|valid[eé])\s*$/i, '').trim());
        for (const x of parDossier) { autoLots.add(x); supInfo[norm].lots.add(x); }
        for (const x of parAe) autoLots.add(x);
      }
    }
    const xlsFiles = files.filter(f => /\.xlsx?$/i.test(f.name) && !f.name.startsWith('~'));
    if (!xlsFiles.length) continue;
    // Display name : retire suffixes "ok", "OK", trailing punctuation
    const display = dirName.replace(/\s+(ok|OK|valid[eé])\s*$/i, '').trim();
    for (const f of xlsFiles) await classifyAndProcess(f, display);
    processedAny = true;
  }

  // Cas 2 : pas de sous-dossier fournisseur exploitable → fichiers au root
  // (cas DCE templates), on les traite comme un fournisseur unique
  if (!processedAny && !stdHandle) {
    const rootFiles = [];
    for await (const [name, handle] of rootHandle.entries()) {
      if (handle.kind === 'file' && /\.xlsx?$/i.test(name) && !name.startsWith('~')) {
        rootFiles.push({ name, handle });
      }
    }
    for (const f of rootFiles) await classifyAndProcess(f, 'Templates AO');
  }

  if (!stdHandle && Object.keys(supInfo).length === 0) {
    warning = 'Aucun fichier xlsx/xls exploitable trouvé — vérifie la structure du dossier.';
  }

  // Scan PDF
  onProgress('Recherche des pièces dans les noms de fichiers…');
  const SKIP_DIRS = new Set([
    'standardises', 'compilation', '__pycache__',
    'qt', 'bpu', 'rse', 'chiffrage',
    'ao', 'reponses', 'action a faire', 'actions a faire',
    'consignes', 'instructions', 'template', 'modele', 'modeles',
  ]);
  // Réutilise la même logique de détection lot/fournisseur que le scan principal
  // Accumule TOUS les dossiers par fournisseur (multi-lots)
  const subdirs2 = await getSubdirs(rootHandle);
  const folderMap = {};      // { normName: { name, handle } } — premier dossier pour le nom
  const folderMapAll = {};   // { normName: [{ name, handle }] } — tous les dossiers (multi-lots)
  if (hasLotStructure) {
    for (const { name: lotName, handle: lotHandle } of subdirs2) {
      if (isLotDir(lotName)) {
        const lotSubs = await getSubdirs(lotHandle);
        for (const { name, handle } of lotSubs) {
          // Ignore les dossiers "documents mise au point" ; un dossier « Compléments <Fournisseur> »
          // est rattaché à ce fournisseur (pièces reçues après demande de compléments)
          if (/mise au point/i.test(name)) continue;
          const compBase2 = extractComplementBase(name);
          const n = normSupName(compBase2 || name);
          if (SKIP_DIRS.has(n)) continue;
          if (!folderMap[n]) folderMap[n] = { name: compBase2 || name, handle };
          else if (!compBase2 && extractComplementBase(folderMap[n].name)) folderMap[n] = { name, handle };
          if (!folderMapAll[n]) folderMapAll[n] = [];
          // Lot de rangement : un acte d'engagement rangé dans « Lot 21/<Fournisseur> » vaut pour le lot 21
          folderMapAll[n].push({ name, handle, lot: parseInt((lotName.match(/\d+/) || ['0'])[0], 10) || null });
        }
      } else {
        if (/mise au point/i.test(lotName)) continue;
        // « Complément <Fournisseur> » à la racine (issu d'un dossier de régularisation) : rattaché au fournisseur
        const compBase3 = extractComplementBase(lotName);
        const n = normSupName(compBase3 || lotName);
        if (!SKIP_DIRS.has(n)) {
          if (!folderMap[n] || (!compBase3 && extractComplementBase(folderMap[n].name))) folderMap[n] = { name: compBase3 || lotName, handle: lotHandle };
          if (!folderMapAll[n]) folderMapAll[n] = [];
          folderMapAll[n].push({ name: lotName, handle: lotHandle });
        }
      }
    }
  } else {
    for (const { name, handle } of subdirs2) {
      if (/mise au point/i.test(name)) continue;
      // Un dossier « Complément <Fournisseur> » est rattaché à ce fournisseur :
      // les pièces reçues après une demande de compléments comptent comme fournies.
      const base = extractComplementBase(name);
      const n = normSupName(base || name);
      if (SKIP_DIRS.has(n)) continue;
      if (!base || !folderMap[n]) folderMap[n] = { name: base || name, handle };
      if (!folderMapAll[n]) folderMapAll[n] = [];
      folderMapAll[n].push({ name, handle });
    }
  }

  // Tout dossier de fournisseur donne une ligne, même si aucun de ses classeurs n'a été reconnu
  // (sauf en mode « fichiers standardisés », où les dossiers de la racine ne sont pas des fournisseurs).
  const hasStdData = Object.keys(supInfo).length > 0;
  if (!hasStdData || !stdHandle) {
    for (const [n, { name }] of Object.entries(folderMap)) {
      ensure(n, name);
    }
  }

  // Matérialise les lots auto-détectés et injecte les colonnes Lot dans docLabels
  if (autoMode && autoLots.size) {
    lots = [...autoLots].sort((a, b) => a - b).map(num => ({ num, label: `Lot ${num}` }));
    docLabels = [...lots.map(l => l.label), ...docLabels];
  }
  // Colonne "Lots positionnés" + AE par lot
  if (lots.length > 0) {
    const aeLotCols = lots.map(l => `AE Lot ${l.num}`);
    // Remplace la colonne globale par : Lots positionnés + AE par lot
    const attriIdx = docLabels.indexOf('ATTRI1 / Acte Engagement');
    if (attriIdx >= 0) {
      docLabels.splice(attriIdx, 1, 'Lots positionnés', ...aeLotCols);
    } else {
      docLabels.push('Lots positionnés', ...aeLotCols);
    }
  }

  // Index global des fichiers contacts (xlsx exploitables + pdf en marqueur)
  onProgress('Recherche fichiers contacts…');
  const allRootFiles = await getAllFiles(rootHandle);
  const contactFiles = allRootFiles.filter(f => {
    if (f.name.startsWith('~')) return false;
    if (!/\.(xlsx?|pdf|docx?)$/i.test(f.name)) return false;
    const p = normSupName(f.path);
    return p.includes('contact') || p.includes('annexe 4') || p.includes('interlocuteur');
  });

  const allNorms = Object.keys(supInfo).sort((a, b) =>
    supInfo[a].displayName.localeCompare(supInfo[b].displayName, 'fr', { sensitivity: 'base' })
  );
  const rows = [];
  for (let i = 0; i < allNorms.length; i++) {
    const n = allNorms[i];
    const info = supInfo[n];
    onProgress(`${i + 1}/${allNorms.length} — ${info.displayName}`);

    let contact = { prenom: '', nom: '', tel: '', mail: '' };
    const folder = folderMap[n];
    const allFolders = folderMapAll[n] || (folder ? [folder] : []);
    let supFiles = [];
    // Accumule les fichiers de TOUS les dossiers du fournisseur (multi-lots)
    for (const f of allFolders) {
      const files = await getAllFiles(f.handle);
      supFiles.push(...(f.lot ? files.map(x => ({ ...x, lotDossier: f.lot })) : files));
    }
    let raw = {};
    // Pièces présentes uniquement dans un dossier « Complément » (reçues après l'offre initiale)
    let enComplement = [];
    if (supFiles.length) {
      raw = detectDocs(supFiles, lots);
      const dossiersCompl = allFolders.filter(f => extractComplementBase(f.name));
      if (dossiersCompl.length && dossiersCompl.length < allFolders.length) {
        let initiaux = [];
        for (const f of allFolders) if (!extractComplementBase(f.name)) initiaux.push(...await getAllFiles(f.handle));
        const rawInit = detectDocs(initiaux, lots);
        enComplement = Object.keys(raw).filter(l => raw[l] && !rawInit[l]);
      }
    }

    // AE / ATTRI1 / Acte d'engagement — détection par lot dans TOUS les fichiers du fournisseur
    // Cherche si le chemin complet (nom fichier + dossiers parents) contient un mot-clé AE
    // Si le fichier contient aussi un numéro de lot → affecté à ce lot uniquement
    // Si le fichier AE n'a PAS de numéro de lot → affecté à TOUS les lots positionnés
    if (lots.length > 0 && supFiles.length > 0) {
      const attriRule = DOC_RULES['ATTRI1 / Acte Engagement'];
      const isAeFile = (p) => {
        if (attriRule.any.some(kw => p.includes(normPath(kw)))) return true;
        if (attriRule.regexAny && attriRule.regexAny.some(rx => rx.test(p))) return true;
        return false;
      };
      if (!attriByLot[n]) attriByLot[n] = {};
      // D'abord : détection par lot spécifique (fichier AE + numéro de lot dans le chemin)
      // Lots cités dans un chemin, y compris les listes : « lot 2 », « LOT 1 et 3 », « lots 1, 2 & 4 »
      const lotsCites = p => {
        const out = new Set();
        // « lot 2 », « lots 1, 2 & 4 », « LOT 1 et 3 » ; une suite séparée par de simples espaces
        // (« LOT N°29-30-31 » une fois normalisé) seulement à partir de trois numéros sans zéro initial,
        // pour ne pas lire « LOT 6/02 FINANCIER » comme « lots 6 et 2 »
        for (const m of p.matchAll(/(?:^|[\s_\-\/\\])lots?\s*(?:n[°o]?\s*)?(\d{1,2}(?:\s*(?:,|et|&|\+)\s*\d{1,2})*)(?:\s+([1-9]\d?(?:\s+[1-9]\d?)+)(?!\d))?/gi)) {
          for (const x of m[1].match(/\d+/g)) out.add(parseInt(x, 10));
          if (m[2] && !/[,&+]|et/.test(m[1])) for (const x of m[2].match(/\d+/g)) out.add(parseInt(x, 10));
        }
        return out;
      };
      // Lots d'un acte : ceux que cite son chemin ; à défaut, le lot du dossier où il est rangé
      const aeParFichier = supFiles.filter(f => isAeFile(normPath(f.path || f.name))).map(f => {
        const cites = lotsCites(normPath(f.path || f.name));
        return cites.size || !f.lotDossier ? cites : new Set([f.lotDossier]);
      });
      for (const lot of lots) {
        if (attriByLot[n][lot.num]) continue;
        attriByLot[n][lot.num] = aeParFichier.some(set => set.has(lot.num));
        // Acte d'engagement nommant ce lot : preuve de positionnement sur le lot
        if (attriByLot[n][lot.num]) (attriExplicite[n] ??= new Set()).add(lot.num);
      }
      // Ensuite : si un fichier AE existe SANS mention de lot → il couvre tous les lots positionnés
      const anyLotRx = /(?:^|[\s_\-\/\\])lot\s*\d+(?:[\s_\-\.\/\\]|$)/i;
      const hasGenericAe = supFiles.some(f => {
        const p = normPath(f.path || f.name);
        return isAeFile(p) && !anyLotRx.test(p) && !f.lotDossier;
      });
      if (hasGenericAe) {
        for (const lot of lots) {
          if (!attriByLot[n][lot.num]) attriByLot[n][lot.num] = true;
        }
      }
    }

    // Étape "rangement virtuel" : classifie tous les fichiers du fournisseur
    // par catégorie (comme l'export zip), puis lit TOUS les fichiers Contacts
    // et fusionne les résultats. Fallback : recherche globale par tokens.
    const classifyFile = (name) => {
      const l = name.toLowerCase();
      if (/standardis/i.test(l)) return null;
      if (/contact|annexe.?4|interlocuteur|coordonn|referent|correspondant/i.test(l)) return 'Contacts';
      if (/bpu|annexe.?5|bordereau|borderau/i.test(l) && !/chiffrage|mission.type/i.test(l)) return 'BPU';
      if (/chiffrage|annexe.?3|mission.type|simulation/i.test(l)) return 'Chiffrage';
      if (/rse|durable|environn/i.test(l)) return 'RSE';
      if (/(?:^|[\s_\-])qt(?:[\s_\-.]|$)|questionnaire.?tech|questionnaire.?technique|annexe.?1/i.test(l)) return 'QT';
      if (/questionnaire/i.test(l)) return 'QT';
      if (/dc1|dc2|kbis|rib|attestation|urssaf|ccap|cctp|attri|engagement|delegation|signe/i.test(l)) return 'Candidature';
      return 'Autres';
    };
    let contactCandidates = supFiles.filter(f => {
      if (f.name.startsWith('~')) return false;
      if (!/\.(xlsx?|pdf|docx?)$/i.test(f.name)) return false;
      return classifyFile(f.name) === 'Contacts';
    });
    if (!contactCandidates.length) {
      const supTokens = n.split(/\s+/).filter(t => t.length > 2);
      contactCandidates = contactFiles.filter(f => {
        const p = normSupName(f.path);
        return supTokens.some(t => p.includes(t));
      });
    }

    // Collecte TOUS les contacts (pas juste le premier)
    const allContacts = [];
    const seen = new Set();
    const pushContact = (c) => {
      if (!c) return;
      if (!c.mail && !c.tel && !c.nom && !c.prenom) return;
      const key = (c.mail || '') + '|' + (c.nom || '').toLowerCase() + '|' + (c.prenom || '').toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      allContacts.push(c);
    };
    let pdfSeen = false;
    const xlsxs = contactCandidates.filter(f => /\.xlsx?$/i.test(f.name));
    const pdfs = contactCandidates.filter(f => /\.pdf$/i.test(f.name));
    const docxs = contactCandidates.filter(f => /\.docx?$/i.test(f.name));
    for (const f of xlsxs) {
      try {
        const file = await f.handle.getFile();
        const buf = await file.arrayBuffer();
        const wb = XLSX.read(buf, { type: 'array' });
        const cs = extractContactsFromWorkbook(wb);
        for (const c of cs) pushContact(c);
      } catch {}
    }
    for (const f of pdfs) {
      pdfSeen = true;
      try {
        const cs = await extractAllContactsFromPdfFile(f.handle);
        for (const c of cs) pushContact(c);
      } catch (e) {
        console.warn('PDF contact extraction failed:', e);
      }
    }
    for (const f of docxs) {
      pdfSeen = true;
      try {
        const cs = await extractAllContactsFromDocxFile(f.handle);
        for (const c of cs) pushContact(c);
      } catch (e) {
        console.warn('DOCX contact extraction failed:', e);
      }
    }
    if (allContacts.length) contact = allContacts[0];
    if (pdfSeen && !allContacts.length) {
      contact._pdfFound = true;
    }

    const bpuMissing = info.bpuMissing || {};
    const bpuHasMissing = Object.keys(bpuMissing).length > 0;
    const lotStatus = info.lotStatus || {};
    const bpuVal = info.hasBpu
      ? (bpuHasMissing ? 'partiel' : 'x')
      : (raw['BPU (Annexe 5)'] ? 'x' : 'non fourni');

    const row = { 'Nom fournisseur': info.displayName };

    // Lots dynamiques — sémantique riche par lot
    // 'x' (rempli) | 'partiel' | 'vide' (template présent mais pas rempli) | '' (absent)
    for (const lot of lots) {
      const lotLabel = docLabels.find(l => l.includes(`Lot ${lot.num}`)) || `Lot ${lot.num}`;
      const ls = lotStatus[lot.num];
      let v = '';
      if (ls) {
        if (ls.status === 'rempli') v = 'x';
        else if (ls.status === 'partiel') v = `partiel ${ls.filledLines}/${ls.totalLines}`;
        else v = 'vide';
      } else if (info.lots.has(lot.num) || raw[`Lot ${lot.num}`]) {
        v = 'x';
      }
      row[lotLabel] = v;
    }
    row._lotStatus = lotStatus;

    // Documents — on écrit sous les deux jeux de clés (court + long)
    // pour gérer DEFAULT_ANALYSE_CONFIG (BPU/QT) et configs détaillées
    // 'x' = présent et rempli · 'vide' = template présent non rempli · 'non fourni' = absent
    const docVal = (present, filled = true) => {
      if (!present) return 'non fourni';
      return filled ? 'x' : 'vide';
    };
    row['BPU (Annexe 5)'] = bpuVal;
    row['BPU'] = bpuVal;
    row['Optim. Tarifaire'] = info.hasOptim
      ? (info.optimFilled ? 'x' : 'vide')
      : (raw['Optim. Tarifaire'] ? 'x' : 'non fourni');
    // À défaut de questionnaire au modèle Unicancer, une réponse technique hors modèle compte comme fournie (et est signalée)
    const qtHors = !info.hasQT && !raw['QT (Annexe 1)'] && info.qtHorsModele;
    row['QT (Annexe 1)'] = docVal(info.hasQT || raw['QT (Annexe 1)'] || raw['QT PDF'] || qtHors);
    row['QT'] = docVal(info.hasQT || raw['QT (Annexe 1)'] || raw['QT PDF'] || qtHors);
    if (qtHors) row._qtHorsModele = info.qtHorsModele;
    row['BPU Chiffrage'] = docVal(info.hasChiffrage || raw['BPU Chiffrage']);
    row['Chiffrage'] = docVal(info.hasChiffrage || raw['BPU Chiffrage']);
    row['Questionnaire RSE'] = docVal(info.hasRse || raw['Questionnaire RSE']);
    row['CCAP signé'] = docVal(raw['CCAP signé']);
    row['CCTP signé'] = docVal(raw['CCTP signé']);
    row['DC1'] = docVal(raw['DC1']);
    row['DC2'] = docVal(raw['DC2']);
    row['DUME'] = docVal(raw['DUME']);
    row['KBIS'] = docVal(raw['KBIS']);
    row['RIB'] = docVal(raw['RIB']);
    row['Attestation assurance'] = docVal(raw['Attestation assurance']);
    row['Attestation fiscale'] = docVal(raw['Attestation fiscale']);
    row['Attestation sociale'] = docVal(raw['Attestation sociale']);
    row['Engagement confidentialité'] = docVal(raw['Engagement confidentialité']);
    row['Marquage CE'] = docVal(raw['Marquage CE']);
    row['Certifications ISO'] = docVal(raw['Certifications ISO']);
    row['Mémoire technique'] = docVal(raw['Mémoire technique']);
    row['Contrat maintenance'] = docVal(raw['Contrat maintenance']);
    row['Rétroplanning'] = docVal(raw['Rétroplanning']);
    row['Partenariat'] = docVal(raw['Partenariat']);
    row['Brochures commerciales'] = docVal(raw['Brochures commerciales']);
    row['Certificats de visites'] = docVal(raw['Certificats de visites']);
    row['Documentation politique RSE'] = docVal(raw['Documentation politique RSE']);
    row['Liste de références'] = docVal(raw['Liste de références']);
    row['Management qualité'] = docVal(raw['Management qualité']);
    row['Modules de formation'] = docVal(raw['Modules de formation']);
    row['Matériovigilance'] = docVal(raw['Matériovigilance']);
    row['Cybersécurité'] = docVal(raw['Cybersécurité']);
    row['RC signé'] = docVal(raw['RC signé']);
    row['Complément CCAP'] = docVal(raw['Complément CCAP']);
    row['Délégation de pouvoir'] = docVal(raw['Délégation de pouvoir']);
    row['Critères économiques'] = docVal(raw['Critères économiques']);
    // Colonne récap lots positionnés
    // Positionnement sûr : dossier de lot ou bordereau de prix. La simple mention « lot N » dans un nom
    // de fichier (devis, certificat de visite « Lot 2 & 5 »…) ne sert que si l'on n'a rien d'autre.
    const lotsSurs = new Set(lots.filter(lot => info.lots.has(lot.num) ||
      (lotStatus[lot.num] && lotStatus[lot.num].status !== 'vide')).map(l => l.num));
    const aeDuLot = attriExplicite[n] || new Set();
    // Mention du lot dans un nom de fichier : retenue, sauf si elle ne vient que de devis ou de certificats de visite
    const mentions = supFiles.length ? detectDocs(supFiles.filter(f => !/visite|devis/i.test(f.name)), lots) : {};
    const estPositionne = num => lotsSurs.has(num) || aeDuLot.has(num) || !!mentions[`Lot ${num}`];
    const posLots = lots.filter(lot => estPositionne(lot.num)).map(l => l.num);
    row['Lots positionnés'] = posLots.length ? posLots.join(', ') : '—';

    // AE / ATTRI1 / Acte d'engagement — par lot
    const supAttri = attriByLot[n] || {};
    if (lots.length > 0) {
      for (const lot of lots) {
        const colName = `AE Lot ${lot.num}`;
        // Positionné = lot trouvé dans le BPU, dans la structure dossier, ou dans les fichiers
        const isPositioned = estPositionne(lot.num);
        if (!isPositioned) {
          row[colName] = '—'; // fournisseur non positionné sur ce lot
        } else {
          row[colName] = supAttri[lot.num] ? 'x' : 'non fourni';
        }
      }
    } else {
      // Pas de lots → colonne globale
      row['ATTRI1 / Acte Engagement'] = docVal(raw['ATTRI1 / Acte Engagement'] || raw['ATTRI1']);
    }
    row['Fiche Contacts'] = docVal(raw['Fiche Contacts']);
    row['PRENOM'] = contact.prenom || '';
    row['NOM'] = contact.nom || '';
    row['TEL'] = contact.tel || '';
    row['MAIL'] = contact.mail || '';
    row['FONCTION'] = contact.fonction || '';
    row._contacts = allContacts;
    if (info.nonConforme) row._nonConforme = true; // dossier marqué « non conforme » par l'acheteur
    row._enComplement = enComplement;
    row._contactPdfOnly = contact._pdfFound === true;
    row._bpuMissing = bpuMissing;

    rows.push(row);
  }

  return { rows, warning, docLabels };
}

// ─── Bundle par type de document ──────────────────────────────────────────────

/**
 * Réorganise un dossier de réponses fournisseur en un zip structuré
 * par type de document : un dossier par catégorie (BPU/QT/RSE/Chiffrage/
 * Candidature/Autres) contenant tous les fichiers de tous les fournisseurs,
 * préfixés par le nom du fournisseur.
 *
 * @param {FileSystemDirectoryHandle} rootHandle
 * @param {function} onProgress
 * @returns {Promise<Blob>} archive zip
 */
export async function bundleResponsesByDocType(rootHandle, onProgress = () => {}) {
  const zip = new JSZip();
  const SKIP = new Set(['standardises', 'compilation', '__pycache__',
    'consignes', 'instructions', 'template', 'modele', 'modeles']);

  const classify = (name) => {
    const l = name.toLowerCase();
    if (/standardis/i.test(l)) return null; // exclure fichiers déjà standardisés
    if (/bpu|annexe.?5|bordereau|borderau/i.test(l) && !/chiffrage|mission.type/i.test(l)) return 'BPU';
    if (/chiffrage|annexe.?3|mission.type|simulation/i.test(l)) return 'Chiffrage';
    if (/rse|durable|environn|developpement.durable/i.test(l)) return 'RSE';
    if (/(?:^|[\s_\-])qt(?:[\s_\-.]|$)|questionnaire.?tech|questionnaire.?technique|annexe.?1/i.test(l)) return 'QT';
    if (/questionnaire/i.test(l)) return 'QT';
    if (/dc1|dc2|kbis|rib|attestation|urssaf|ccap|cctp|attri|engagement|delegation|signe/i.test(l)) return 'Candidature';
    if (/contact|annexe.?4|interlocuteur/i.test(l)) return 'Contacts';
    return 'Autres';
  };

  const subdirs = await getSubdirs(rootHandle);
  const isLotDir2 = (n) => /^lot\s*\d+$/i.test(n.trim());
  const hasLots = subdirs.some(s => isLotDir2(s.name));

  let supplierDirs = [];
  if (hasLots) {
    for (const { name, handle } of subdirs) {
      if (isLotDir2(name)) {
        const lotSubs = await getSubdirs(handle);
        for (const sub of lotSubs) {
          if (!SKIP.has(normSupName(sub.name))) {
            const key = normSupName(sub.name);
            if (!supplierDirs.some(s => normSupName(s.name) === key)) {
              supplierDirs.push(sub);
            }
          }
        }
      } else if (!SKIP.has(normSupName(name))) {
        supplierDirs.push({ name, handle });
      }
    }
  } else {
    supplierDirs = subdirs.filter(s => !SKIP.has(normSupName(s.name)));
  }
  if (!supplierDirs.length) {
    throw new Error('Aucun sous-dossier fournisseur trouvé.');
  }

  let totalFiles = 0;
  for (let i = 0; i < supplierDirs.length; i++) {
    const { name: dirName, handle } = supplierDirs[i];
    const display = dirName.replace(/\s+(ok|OK|valid[eé])\s*$/i, '').trim();
    const safeSup = display.replace(/[\\/:*?"<>|]/g, '_');
    onProgress(`${i + 1}/${supplierDirs.length} — ${display}`);
    const files = await getAllFiles(handle);
    for (const f of files) {
      if (f.name.startsWith('~') || f.name.startsWith('.')) continue;
      const cat = classify(f.name);
      if (!cat) continue;
      try {
        const file = await f.handle.getFile();
        const buf = await file.arrayBuffer();
        const ext = (f.name.match(/\.[^.]+$/) || [''])[0];
        const baseName = f.name.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]/g, '_');
        zip.file(`${cat}/${safeSup} - ${baseName}${ext}`, buf);
        totalFiles++;
      } catch {}
    }
  }

  if (!totalFiles) throw new Error('Aucun fichier classé trouvé dans les sous-dossiers.');
  onProgress(`Génération du zip (${totalFiles} fichiers)…`);
  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
}

// ─── Compilation QT ───────────────────────────────────────────────────────────

export async function compileQT(rootHandle, config, selectedLots) {
  const { bpuReqCols = {} } = config;
  const stdDir = await findStdDir(rootHandle);
  if (!stdDir) throw new Error('Dossier "Standardisés" introuvable.');

  const qtDir = await findSubdirByName(stdDir, 'QT') ?? stdDir;
  const xlsxFiles = await listXlsxFiles(qtDir, /_QT_standardis[eé]\.xlsx$/i);

  // BPU source de vérité
  const bpuLotSups = {};
  for (const lotNum of selectedLots) bpuLotSups[lotNum] = new Set();

  const bpuDir = await findSubdirByName(stdDir, 'BPU');
  if (bpuDir) {
    for await (const [name, handle] of bpuDir.entries()) {
      if (handle.kind !== 'file' || !/\.xlsx$/i.test(name) || name.startsWith('~')) continue;
      const supName = name.replace(/_BPU_standardis[eé]\.xlsx$/i, '').trim();
      try {
        const wb = await readXlsxHandle(handle);
        for (const s of wb.SheetNames) {
          let ln = 0;
          for (const lotNum of selectedLots) {
            if (new RegExp(`lot\\s*${lotNum}`, 'i').test(s)) { ln = lotNum; break; }
          }
          if (!ln) continue;
          const req = bpuReqCols[ln] || [];
          const raw = XLSX.utils.sheet_to_json(wb.Sheets[s], { header: 1, defval: '' });
          const dRows = raw.slice(1).filter(r => String(r[0] || '').trim());
          if (req.some(ci => dRows.some(r => isRealVal(r[ci])))) bpuLotSups[ln].add(supName);
        }
      } catch {}
    }
  }

  const result = {};
  for (const lot of selectedLots) {
    const lotSheetName = `QT LOT ${lot}`;
    const supData = {};

    for (const { handle, supName } of xlsxFiles) {
      const wb = await readXlsxHandle(handle);
      if (!wb.SheetNames.includes(lotSheetName)) continue;
      const raw = XLSX.utils.sheet_to_json(wb.Sheets[lotSheetName], { header: 1, defval: '' });
      const rows = raw.slice(1).filter(r => String(r[0] || '').trim());
      supData[supName] = rows.map(r => ({
        q: String(r[0] || '').trim(),
        a: String(r[2] || '').trim(),
      }));
    }

    for (const supName of (bpuLotSups[lot] || [])) {
      if (!supData[supName]) supData[supName] = [];
    }

    if (!Object.keys(supData).length) continue;

    const refSup = Object.keys(supData).find(s => supData[s].length > 0);
    if (!refSup) continue;
    const questions = supData[refSup].map(d => d.q);
    const supNames = Object.keys(supData).sort((a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base' }));

    const compiled = [['Question', ...supNames]];
    questions.forEach((q, qi) => {
      compiled.push([q, ...supNames.map(sup => {
        const rows = supData[sup];
        if (!rows.length) return '';
        return rows[qi]?.a || rows.find(r => r.q === q)?.a || '';
      })]);
    });

    const realQIdx = questions
      .map((_, qi) => supNames.some(sup => supData[sup][qi]?.a) ? qi : -1)
      .filter(i => i >= 0);
    const totalReal = realQIdx.length || questions.length;

    const supStatus = {};
    supNames.forEach(sup => {
      if (!supData[sup].length) {
        supStatus[sup] = { status: 'absent', filled: 0, total: totalReal };
      } else {
        const filled = realQIdx.filter(qi => supData[sup][qi]?.a).length;
        const status = filled === totalReal ? 'ok' : filled > 0 ? 'partial' : 'empty';
        supStatus[sup] = { status, filled, total: totalReal };
      }
    });

    result[lot] = { compiled, supStatus, questions, supData };
  }
  return result;
}

// ─── Compilation RSE ──────────────────────────────────────────────────────────

export async function compileRSE(rootHandle) {
  const stdDir = await findStdDir(rootHandle);
  if (!stdDir) throw new Error('Dossier "Standardisés" introuvable.');

  const rseDir = await findSubdirByName(stdDir, 'RSE');
  if (!rseDir) throw new Error('Dossier Standardisés/RSE/ introuvable.');

  const xlsxFiles = await listXlsxFiles(rseDir, /_RSE_standardis[eé]\.xlsx$/i);
  const SHEET = 'RSE DD';
  const supData = {};

  for (const { handle, supName } of xlsxFiles) {
    try {
      const wb = await readXlsxHandle(handle);
      if (!wb.SheetNames.includes(SHEET)) continue;
      const raw = XLSX.utils.sheet_to_json(wb.Sheets[SHEET], { header: 1, defval: '' });
      const rows = raw.slice(1).filter(r => String(r[0] || '').trim() || String(r[1] || '').trim());
      if (!rows.some(r => String(r[2] || '').trim())) continue;
      supData[supName] = rows;
    } catch {}
  }

  if (!Object.keys(supData).length) return {};

  const refSup = Object.keys(supData).reduce((a, b) => supData[a].length >= supData[b].length ? a : b);
  const refRows = supData[refSup];
  const supNames = Object.keys(supData);

  const compiled = [['Thème', 'Question', ...supNames]];
  refRows.forEach((refRow, qi) => {
    compiled.push([
      String(refRow[0] || '').trim(),
      String(refRow[1] || '').trim(),
      ...supNames.map(sup => {
        const row = supData[sup][qi];
        return row ? String(row[2] || '').trim() : '';
      }),
    ]);
  });

  return { compiled, supNames };
}

// ─── Compilation BPU ──────────────────────────────────────────────────────────

/** Résout la keyFn à partir d'un identifiant string */
function resolveKeyFn(keyFnId) {
  if (keyFnId === 'profil-niveau') return r => `${String(r[0] || '').trim()}||${String(r[1] || '').trim()}`;
  if (keyFnId === 'profil') return r => String(r[0] || '').trim();
  return r => String(r[0] || '').trim();
}

export async function compileBPU(rootHandle, config) {
  const { lotSheets = [] } = config;
  const stdDir = await findStdDir(rootHandle);
  if (!stdDir) throw new Error('Dossier "Standardisés" introuvable.');

  const bpuDir = await findSubdirByName(stdDir, 'BPU');
  if (!bpuDir) throw new Error('Dossier Standardisés/BPU/ introuvable.');

  const xlsxFiles = await listXlsxFiles(bpuDir, /_BPU_standardis[eé]\.xlsx$/i);
  const result = {};

  for (const lotDef of lotSheets) {
    const keyFn = resolveKeyFn(lotDef.keyFn);
    const supPrices = {};
    const keyOrder = [];
    const keyRowMap = {};

    for (const { handle, supName } of xlsxFiles) {
      try {
        const wb = await readXlsxHandle(handle);
        if (!wb.SheetNames.includes(lotDef.name)) continue;
        const raw = XLSX.utils.sheet_to_json(wb.Sheets[lotDef.name], { header: 1, defval: '' });
        const rows = raw.slice(1).filter(r => String(r[0] || '').trim());
        const priceMap = new Map();
        for (const row of rows) {
          const key = keyFn(row);
          if (!key) continue;
          const price = String(row[lotDef.priceCol] || '').trim();
          priceMap.set(key, price);
          if (!keyRowMap[key]) { keyRowMap[key] = row; keyOrder.push(key); }
        }
        if ([...priceMap.values()].some(p => p !== '')) supPrices[supName] = priceMap;
      } catch {}
    }

    if (!Object.keys(supPrices).length) continue;

    const supNames = Object.keys(supPrices);
    const compiled = [[...lotDef.headers, ...supNames]];
    for (const key of keyOrder) {
      const refRow = keyRowMap[key];
      const rowCells = lotDef.headers.map((_, hi) => String(refRow[hi] || '').trim());
      rowCells.push(...supNames.map(sup => supPrices[sup]?.get(key) || ''));
      compiled.push(rowCells);
    }

    result[lotDef.name] = { compiled, supNames };
  }

  return result;
}

// ─── Compilation Chiffrage ────────────────────────────────────────────────────

export async function compileChiffrage(rootHandle, config) {
  const { chiffrageLotSheets = [] } = config;
  const stdDir = await findStdDir(rootHandle);
  if (!stdDir) throw new Error('Dossier "Standardisés" introuvable.');

  const chiffrageDir = await findSubdirByName(stdDir, 'Chiffrage');
  if (!chiffrageDir) throw new Error('Dossier Standardisés/Chiffrage/ introuvable.');

  const xlsxFiles = await listXlsxFiles(chiffrageDir, /_Chiffrage_standardis[eé]\.xlsx$/i);
  const result = {};

  for (const sheetName of chiffrageLotSheets) {
    const supPrices = {};
    const keyOrder = [];
    const keyRowMap = {};

    for (const { handle, supName } of xlsxFiles) {
      try {
        const wb = await readXlsxHandle(handle);
        if (!wb.SheetNames.includes(sheetName)) continue;
        const raw = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, defval: '' });
        const rows = raw.slice(1).filter(r => String(r[0] || '').trim());
        const priceMap = new Map();
        for (const row of rows) {
          const profil = String(row[0] || '').trim();
          const niveau = String(row[1] || '').trim();
          const duree = String(row[2] || '').trim();
          const key = `${profil}||${niveau}||${duree}`;
          if (!profil) continue;
          priceMap.set(key, String(row[3] || '').trim());
          if (!keyRowMap[key]) { keyRowMap[key] = row; keyOrder.push(key); }
        }
        if ([...priceMap.values()].some(p => p !== '')) supPrices[supName] = priceMap;
      } catch {}
    }

    if (!Object.keys(supPrices).length) continue;

    const supNames = Object.keys(supPrices);
    const compiled = [['Profil', 'Niveau expérience', 'Durée mission', ...supNames]];
    for (const key of keyOrder) {
      const refRow = keyRowMap[key];
      compiled.push([
        String(refRow[0] || '').trim(),
        String(refRow[1] || '').trim(),
        String(refRow[2] || '').trim(),
        ...supNames.map(sup => supPrices[sup]?.get(key) || ''),
      ]);
    }

    result[sheetName] = { compiled, supNames };
  }

  return result;
}

// ─── Exports Excel ────────────────────────────────────────────────────────────

export function download(data, filename, type = 'application/octet-stream') {
  const url = URL.createObjectURL(new Blob([data], { type }));
  Object.assign(document.createElement('a'), { href: url, download: filename }).click();
  URL.revokeObjectURL(url);
}
