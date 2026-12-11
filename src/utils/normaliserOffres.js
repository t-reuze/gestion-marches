/**
 * Normalisation de l'arborescence d'un dossier d'offres, avant toute analyse.
 *
 * Les acheteurs rangent les offres librement. Trois écarts au rangement « Lot N / Fournisseur / … »
 * faussaient la liste des fournisseurs :
 *  1. Un dossier « Régularisation » (ou « Compléments ») à la racine, qui contient un sous-dossier par
 *     candidat : ce n'est pas un fournisseur, chaque sous-dossier est un complément du candidat.
 *  2. Des pièces posées directement dans un dossier de lot, sans dossier au nom du candidat
 *     (souvent avec un sous-dossier d'export Google Drive « …-20250311T100407Z-001 ») : c'est l'offre
 *     d'un candidat non nommé. S'il est le seul candidat de régularisation à citer ce lot, on lui
 *     donne son nom.
 *  3. Un même candidat écrit de deux façons par inversion de deux lettres (« ACSND » / « ASCND ») :
 *     on garde l'orthographe la plus fréquente.
 *
 * Les règles sont calculées une fois (calculerPlan) puis appliquées soit à des chemins
 * (normaliserChemin : envoi à Claude, classement), soit à des dossiers du navigateur
 * (arborescenceNormalisee : moteur d'analyse). Rien n'est écrit sur le disque.
 */

const RX_LOT = /^lot\s*\d+$/i;
const RX_REGUL = /^(?:\d{0,2}[\s._\-]*)?(?:r[ée]gularisations?|compl[ée]ments?|pi[eè]ces?\s+compl[ée]mentaires?)(?:\s+(?:des\s+)?(?:offres?|candidats?|plis))?$/i;
const RX_COMPL = /^compl[ée]ments?\s+(?:\d+\s+)?(.+)$/i;
const RX_EXPORT = /-\d{8}T\d{6}Z-\d{3}$/;
const RX_ARCHIVES = /^\d{0,2}[\s_\-]*(?:zips?|archives?)$/i;
const RX_SUFFIXE_LOT = /^(.+?)\s*[-–_]\s*(?:lot\s*)?(\d{1,2})$/i;
// Sous-dossier qui range une pièce (« 1_Fiche_contacts », « 9_CCAP_signé », « Documentation ») et non un candidat
const RX_PIECE = /^\d{1,2}\s*[_.\-]|ccap|cctp|kbis|\brib\b|\brse\b|attestation|fiche|contact|dume|\bdc ?[12]\b|engagement|questionnaire|\bbpu\b|bordereau|documentation|formation|maintenance|r[ée]f[ée]rence|marquage|reporting|qualit|signature|candidature|technique|administrati|financi|mat[ée]riovigilance|management|assurance|confidentialit/i;
const IGNORES = /^(?:thumbs\.db|desktop\.ini|\.ds_store)$/i;
const FORMES = new Set(['sas', 'sarl', 'eurl', 'sa', 'gmbh', 'ltd', 'inc', 'france', 'group', 'groupe', 'spa', 'bv', 'ag', 'et', 'de', 'des', 'du', 'la', 'le']);

const compact = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
const mots = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
const initiales = s => mots(s).filter(m => !FORMES.has(m)).map(m => m[0]).join('');
const lotsCites = nom => new Set([...String(nom).matchAll(/lot[\s_\-]*(?:n[°o]?\s*)?(\d{1,2})(?!\d)/gi)].map(m => parseInt(m[1], 10)));

/** Deux noms identiques à une inversion de deux lettres voisines près. */
function transposition(a, b) {
  if (a.length !== b.length || a.length < 4 || a === b) return false;
  const d = [];
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d.push(i);
  return d.length === 2 && d[1] === d[0] + 1 && a[d[0]] === b[d[1]] && a[d[1]] === b[d[0]];
}

/**
 * Rapproche un nom abrégé (« NEB », « STD BIOTOOLS », « thermofisher LT », « Illumina ») d'un des
 * candidats connus. Renvoie le nom connu, ou null si aucun ou plusieurs correspondent.
 */
export function rapprocherNom(nom, connus) {
  const c = compact(nom), m = mots(nom).filter(x => !FORMES.has(x));
  if (!c) return null;
  const tests = [
    k => compact(k) === c,
    k => (c.length >= 4 && compact(k).startsWith(c)) || (compact(k).length >= 4 && c.startsWith(compact(k))),
    k => initiales(k).length >= 2 && (initiales(k) === c || m.includes(initiales(k))),
    k => m.some(x => x.length >= 5 && mots(k).includes(x)),
  ];
  for (const t of tests) {
    const ok = [...new Set(connus.filter(t))];
    if (ok.length === 1) return ok[0];
    if (ok.length > 1) return null;
  }
  return null;
}

/** Dossier qui regroupe des compléments, un sous-dossier par candidat (« Régularisation », « zip + compléments »). */
const estConteneurComplements = d => d.sousDossiers.length > 0 && (RX_REGUL.test(d.nom.trim())
  || d.sousDossiers.filter(s => RX_COMPL.test(s.nom)).length >= Math.max(2, d.sousDossiers.length * 0.6));

/**
 * @param {object} vue  { dossiers: [{ nom, sousDossiers: [{ nom, fichiers: string[] (noms, récursif) }], fichiers: string[] }] }
 *                      deux premiers niveaux du dossier d'offres (fichiers du 1er niveau : noms directs).
 * @returns {object} plan
 */
export function calculerPlan(vue) {
  const plan = { regul: new Set(), complements: new Map(), lotsSansDossier: new Map(), suffixes: new Map(), renommages: new Map(), actif: false };
  const dossiers = (vue.dossiers || []).filter(d => !RX_ARCHIVES.test(d.nom) && !d.nom.startsWith('.'));
  const parLot = dossiers.some(d => RX_LOT.test(d.nom.trim()));

  // 1. Dossiers de compléments / régularisation (un sous-dossier par candidat) : candidats, confirmés plus bas
  const conteneurs = new Set(dossiers.filter(d => !RX_LOT.test(d.nom.trim()) && estConteneurComplements(d)).map(d => d.nom));

  // 2. Numéro du lot collé au nom du candidat dans un dossier de lot (« FOURNISSEUR - 13 »)
  if (parLot) for (const d of dossiers) {
    if (!RX_LOT.test(d.nom.trim())) continue;
    const n = parseInt(d.nom.match(/\d+/)[0], 10);
    for (const s of d.sousDossiers) { const m = s.nom.match(RX_SUFFIXE_LOT); if (m && parseInt(m[2], 10) === n && !RX_PIECE.test(m[1])) plan.suffixes.set(s.nom, m[1].trim()); }
  }
  const sansSuffixe = nom => plan.suffixes.get(nom) || nom;

  // Candidats connus (dossiers à leur nom) et nombre de fichiers
  const occurrences = new Map(); // compact → { nom, n }
  const compter = (nom, n) => { const k = compact(nom); const o = occurrences.get(k) || { nom, n: 0 }; o.n += n; occurrences.set(k, o); };
  const lotEntier = new Set(); // dossiers de lot qui contiennent directement l'offre d'un seul candidat
  for (const d of dossiers) {
    if (conteneurs.has(d.nom)) continue;
    if (parLot && RX_LOT.test(d.nom.trim())) {
      const subs = d.sousDossiers.filter(s => !RX_EXPORT.test(s.nom));
      const libres = d.fichiers.filter(f => !IGNORES.test(f) && !f.startsWith('~') && !f.startsWith('.'));
      if (libres.length >= 2 && subs.length && subs.filter(s => RX_PIECE.test(s.nom)).length >= subs.length * 0.6) { lotEntier.add(d.nom); continue; }
      for (const s of subs) compter(sansSuffixe(s.nom), s.fichiers.length || 1);
    } else compter(d.nom, d.sousDossiers.reduce((t, s) => t + s.fichiers.length, d.fichiers.length) || 1);
  }
  const connus = () => [...occurrences.values()].map(o => o.nom);

  // Conteneur confirmé : nommé « Régularisation » / « Compléments », ou dont la plupart des sous-dossiers
  // se rattachent à des candidats connus (« zip + compléments »). Un dossier « Lettres de demande de
  // compléments » (« Compléments ADM », « Compléments QT ») reste tel quel.
  for (const nom of conteneurs) {
    const d = dossiers.find(x => x.nom === nom);
    const rattaches = d.sousDossiers.filter(s => rapprocherNom((s.nom.match(RX_COMPL)?.[1] || s.nom).trim(), connus())).length;
    if (RX_REGUL.test(nom.trim()) || rattaches >= Math.max(2, d.sousDossiers.length * 0.6)) plan.regul.add(nom);
    else compter(nom, 1);
  }

  // 3. Compléments : rattachés au candidat connu dont ils portent le nom, même abrégé
  const candidatsRegul = []; // { nom, lots:Set, connu:boolean }
  for (const d of dossiers) {
    if (!plan.regul.has(d.nom)) continue;
    for (const s of d.sousDossiers) {
      const base = (s.nom.match(RX_COMPL)?.[1] || s.nom).trim();
      const connu = rapprocherNom(base, connus());
      plan.complements.set(d.nom + '/' + s.nom, connu || base);
      const lots = new Set(); for (const f of s.fichiers) for (const l of lotsCites(f)) lots.add(l);
      candidatsRegul.push({ nom: connu || base, lots, connu: !!connu });
    }
  }

  // 4. Pièces posées à la racine d'un dossier de lot : offre d'un candidat non nommé
  if (parLot) {
    for (const d of dossiers) {
      if (!RX_LOT.test(d.nom.trim())) continue;
      const libres = d.fichiers.filter(f => !IGNORES.test(f) && !f.startsWith('~') && !f.startsWith('.'));
      if (libres.length < 2) continue;
      const lot = parseInt(d.nom.match(/\d+/)[0], 10);
      const entier = lotEntier.has(d.nom);
      const exports = new Set(d.sousDossiers.filter(s => entier || RX_EXPORT.test(s.nom)).map(s => s.nom));
      let nom = null;
      // a) préfixe commun des fichiers (« LT_Pouvoir.pdf », « LT_Précisions… ») = initiales d'un candidat connu
      const prefixes = new Map();
      for (const f of libres) { const m = f.match(/^([A-Z]{2,5})[_\s\-]/); if (m) prefixes.set(m[1], (prefixes.get(m[1]) || 0) + 1); }
      const [pref, nb] = [...prefixes.entries()].sort((a, b) => b[1] - a[1])[0] || [];
      if (pref && nb >= 2) { const ok = connus().filter(k => initiales(k) === pref.toLowerCase()); if (ok.length === 1) nom = ok[0]; }
      // b) seul candidat de régularisation sans dossier d'offre qui ne cite que ce lot
      if (!nom) {
        const cand = candidatsRegul.filter(c => !c.connu && c.lots.size === 1 && c.lots.has(lot));
        if (cand.length === 1) nom = cand[0].nom;
      }
      plan.lotsSansDossier.set(d.nom, { nom: nom || `Candidat sans dossier (Lot ${lot})`, exports });
    }
  }

  // 5. Inversions de lettres (« ACSND » / « ASCND ») : orthographe la plus fréquente
  for (const c of candidatsRegul) if (!c.connu) compter(c.nom, 1);
  const cles = [...occurrences.keys()];
  for (let i = 0; i < cles.length; i++) for (let j = i + 1; j < cles.length; j++) {
    if (!transposition(cles[i], cles[j])) continue;
    const a = occurrences.get(cles[i]), b = occurrences.get(cles[j]);
    const [garde, remplace] = a.n >= b.n ? [a, b] : [b, a];
    plan.renommages.set(compact(remplace.nom), garde.nom);
  }
  // 6. Nom abrégé d'un autre candidat (« AGILENT » / « AGILENT TECHNOLOGIES FRANCE ») : nom complet
  for (const a of cles) {
    if (a.length < 5 || plan.renommages.has(a)) continue;
    // Le nom long doit désigner une société, pas des documents (« VisionRT - documents mise au point »)
    const longs = cles.filter(b => b !== a && b.startsWith(a) && !plan.renommages.has(b)
      && !/miseaupoint|complement|document|lettre|offre|dossier|piece|reponse|signature/.test(b.slice(a.length)));
    if (longs.length === 1) plan.renommages.set(a, occurrences.get(longs[0]).nom);
  }

  plan.actif = plan.regul.size > 0 || plan.lotsSansDossier.size > 0 || plan.renommages.size > 0 || plan.suffixes.size > 0;
  return plan;
}

const renommer = (plan, nom) => { const n = plan.suffixes.get(nom) || nom; return plan.renommages.get(compact(n)) || n; };
const nomComplement = (plan, conteneur, sous) => `Complément ${renommer(plan, plan.complements.get(conteneur + '/' + sous) || (sous.match(RX_COMPL)?.[1] || sous).trim())}`;

/** Applique le plan à un chemin relatif « a/b/c.pdf ». Renvoie le chemin normalisé. */
export function normaliserChemin(plan, chemin) {
  if (!plan?.actif) return chemin;
  const seg = String(chemin).split('/');
  if (seg.length >= 2 && plan.regul.has(seg[0])) {
    if (seg.length === 2) return seg[1]; // courrier de régularisation posé à la racine : pièce commune
    return [nomComplement(plan, seg[0], seg[1]), ...seg.slice(2)].join('/');
  }
  const lot = plan.lotsSansDossier.get(seg[0]);
  if (lot) {
    if (seg.length === 2) return [seg[0], lot.nom, seg[1]].join('/');
    if (lot.exports.has(seg[1])) return [seg[0], lot.nom, ...seg.slice(1)].join('/');
  }
  if (seg.length >= 3 && RX_LOT.test(seg[0].trim())) return [seg[0], renommer(plan, seg[1]), ...seg.slice(2)].join('/');
  if (seg.length >= 2) return [renommer(plan, seg[0]), ...seg.slice(1)].join('/');
  return chemin;
}

/** Plan calculé à partir d'une liste de chemins relatifs. */
export function planDepuisChemins(chemins) {
  const dossiers = new Map();
  for (const c of chemins) {
    const seg = String(c).split('/');
    if (seg.length < 2) continue;
    if (!dossiers.has(seg[0])) dossiers.set(seg[0], { nom: seg[0], sousDossiers: new Map(), fichiers: [] });
    const d = dossiers.get(seg[0]);
    if (seg.length === 2) d.fichiers.push(seg[1]);
    else {
      if (!d.sousDossiers.has(seg[1])) d.sousDossiers.set(seg[1], { nom: seg[1], fichiers: [] });
      d.sousDossiers.get(seg[1]).fichiers.push(seg[seg.length - 1]);
    }
  }
  return calculerPlan({ dossiers: [...dossiers.values()].map(d => ({ ...d, sousDossiers: [...d.sousDossiers.values()] })) });
}

// ─── Application aux dossiers du navigateur (File System Access API) ─────────

function dossierVirtuel(nom, lister) {
  const h = {
    kind: 'directory', name: nom, _virtuel: true,
    async *entries() { for (const e of await lister()) yield e; },
    async *values() { for (const [, v] of await lister()) yield v; },
    async *keys() { for (const [k] of await lister()) yield k; },
    async getDirectoryHandle(n) { const e = (await lister()).find(([k, v]) => k === n && v.kind === 'directory'); if (!e) throw new DOMException('absent', 'NotFoundError'); return e[1]; },
    async getFileHandle(n) { const e = (await lister()).find(([k, v]) => k === n && v.kind === 'file'); if (!e) throw new DOMException('absent', 'NotFoundError'); return e[1]; },
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
  };
  h[Symbol.asyncIterator] = h.entries;
  return h;
}
const lire = async h => { const o = []; for await (const e of h.entries()) o.push(e); return o; };
const renomme = (h, nom) => (h.name === nom ? h : dossierVirtuel(nom, () => lire(h)));

async function nomsRecursifs(h, prof = 0) {
  const o = [];
  if (prof > 6) return o;
  for await (const [n, v] of h.entries()) {
    if (v.kind === 'file') o.push(n);
    else if (!RX_ARCHIVES.test(n)) o.push(...await nomsRecursifs(v, prof + 1));
  }
  return o;
}

/**
 * Renvoie un dossier « normalisé » (lecture seule, construit à la volée) ou le dossier d'origine
 * si aucune règle ne s'applique. Lit les deux premiers niveaux, et le contenu des seuls dossiers
 * de régularisation.
 * @returns {Promise<{ racine: FileSystemDirectoryHandle, plan: object }>}
 */
export async function arborescenceNormalisee(racine) {
  if (!racine || racine._virtuel) return { racine, plan: null };
  const niveau1 = await lire(racine);
  const vue = { dossiers: [] };
  for (const [nom, h] of niveau1) {
    if (h.kind !== 'directory' || nom.startsWith('.') || RX_ARCHIVES.test(nom)) continue;
    const d = { nom, sousDossiers: [], fichiers: [] };
    const subs = [];
    for (const [n2, h2] of await lire(h)) {
      if (h2.kind === 'file') d.fichiers.push(n2);
      else { subs.push(h2); d.sousDossiers.push({ nom: n2, fichiers: [] }); }
    }
    // Contenu des seuls dossiers de compléments (lots cités par les fichiers)
    if (!RX_LOT.test(nom.trim()) && estConteneurComplements(d)) {
      for (let i = 0; i < subs.length; i++) d.sousDossiers[i].fichiers = await nomsRecursifs(subs[i]);
    }
    vue.dossiers.push(d);
  }
  const plan = calculerPlan(vue);
  if (!plan.actif) return { racine, plan };

  const lister = async () => {
    const sortie = [];
    for (const [nom, h] of niveau1) {
      if (h.kind === 'file') { sortie.push([nom, h]); continue; }
      if (plan.regul.has(nom)) {
        for (const [n2, h2] of await lire(h)) {
          if (h2.kind === 'file') sortie.push([n2, h2]);
          else { const n = nomComplement(plan, nom, n2); sortie.push([n, renomme(h2, n)]); }
        }
        continue;
      }
      const lot = plan.lotsSansDossier.get(nom);
      if (lot || (RX_LOT.test(nom.trim()) && (plan.renommages.size || plan.suffixes.size))) {
        sortie.push([nom, dossierVirtuel(nom, async () => {
          const contenu = await lire(h), o = [], candidat = [];
          for (const [n2, h2] of contenu) {
            if (lot && (h2.kind === 'file' || lot.exports.has(n2))) { candidat.push([n2, h2]); continue; }
            const n = h2.kind === 'directory' ? renommer(plan, n2) : n2;
            o.push([n, h2.kind === 'directory' ? renomme(h2, n) : h2]);
          }
          if (candidat.length) o.push([lot.nom, dossierVirtuel(lot.nom, async () => candidat)]);
          return o;
        })]);
        continue;
      }
      const n = RX_LOT.test(nom.trim()) ? nom : renommer(plan, nom);
      sortie.push([n, renomme(h, n)]);
    }
    return sortie;
  };
  return { racine: dossierVirtuel(racine.name, lister), plan };
}
