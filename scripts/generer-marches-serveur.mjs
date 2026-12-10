#!/usr/bin/env node
/**
 * Produit src/data/marchesServeur.js à partir d'un relevé des dossiers du serveur des achats
 * (JSON : [{ perimetre, famille, periode, modifie, dossiers }], obtenu par simple lecture des noms de dossiers).
 *   node scripts/generer-marches-serveur.mjs "<relevé.json>" [date du relevé AAAA-MM-JJ]
 * Le stade de chaque marché est DÉDUIT des noms de sous-dossiers (DCE, Offres, Notifications…) : à valider.
 */
import fs from 'node:fs';
const [src, dateReleve = new Date().toISOString().slice(0, 10)] = process.argv.slice(2);
const brut = JSON.parse(fs.readFileSync(src, 'utf8').replace(/^\uFEFF/, ''));
const annee = parseInt(dateReleve.slice(0, 4), 10);

// Marchés déjà présents dans PRISM : on garde leur identifiant (pages et données existantes) et on met à jour leur stade
const EXISTANTS = {
  'Accélerateurs|Marchés 2023-2026': 'inv-accelerateurs', 'Biologie Moléculaire|2026-2029': 'bio-mol', 'LERT|': 'lert',
  'Médecine Nucléaire|5.Marché_2026-2029': 'med-nuc', 'Anapath|2022-2025': 'anapath', 'Téléradiologie|': 'telerad',
  'Intelligence Artificielle (IA)|': 'ia', 'Télécoms|Marché 2026-2029_AL111': 'telecoms', 'Stérilisation|MARCHE 2026': 'sterilisation',
  'Linge|Marché 2026': 'linge', 'Fournitures de laboratoire|MARCHE 2023 - 2026': 'fournitures-labo',
  'Contrôles réglementaires|MARCHE 2026 Technique': 'ctrl-regl-log', 'Intérim ET recrutement|Marché 2027': 'interim',
  'Contrôles réglementaires|MARCHE 2025': 'ctrl-regl-al109',
};
const NOMS = { 'Anapath': 'Anatomopathologie', 'Accélerateurs': 'Accélérateurs Radiothérapie', 'AO Radioprotection': 'Radioprotection', 'Intérim ET recrutement': 'Intérim et recrutement',
  'Tables_radiologie_arceaux_echographes_bloc': 'Tables de radiologie, arceaux et échographes de bloc', 'Travaux': 'Travaux — contrôle technique et CSPS', 'Intelligence Artificielle (IA)': 'Intelligence artificielle',
  'Contrôle Qualité externes Radiologie Médecine Nucléaire_PPE048': 'Contrôle qualité externe — radiologie et médecine nucléaire', 'SIRH Outil Talents, Formation et Recrutement': 'SIRH — talents, formation et recrutement' };
const STADES = [
  ['reporting', /reporting|suivi|envoi (?:aux )?clcc|dossiers? clcc|envoi aux centres|lancement du march/i, 'Notifié, en exécution'],
  ['attribution', /notif|contrat|mise au point|attribution/i, 'Attribution et contrats'],
  ['analyse', /offre|analyse|comit[ée]|(?:^|[\s.\-_])cs(?:$|[\s.\-_])/i, 'Offres reçues, analyse en cours'],
  ['ouvert', /dce|publi|dematis/i, 'Consultation en préparation ou publiée'],
];
const slug = t => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);

const retenus = [];
const parFamille = new Map();
for (const e of brut) {
  if (/sans suite|Enquete IGAS|Robot_Chirurgie/i.test(e.famille + ' ' + e.periode)) continue;       // procédures abandonnées, dossiers d'enquête
  const dossiers = String(e.dossiers || '').split(' ; ').filter(Boolean);
  if (!e.periode && (e.modifie < '2024-01' || !dossiers.length)) continue;                           // projets anciens ou dossiers vides
  const ans = [...String(e.periode).matchAll(/20\d\d/g)].map(m => +m[0]);
  const debut = ans.length ? Math.min(...ans) : null, fin = ans.length ? Math.max(...ans) : null;
  const k = e.perimetre + '|' + e.famille;
  if (!parFamille.has(k)) parFamille.set(k, []);
  parFamille.get(k).push({ ...e, dossiers, debut, fin });
}
for (const liste of parFamille.values()) {
  // Par famille : le marché le plus récent, plus les précédents encore en vigueur à la date du relevé
  liste.sort((a, b) => (b.debut ?? 9999) - (a.debut ?? 9999));
  // « Marché 2025 » (une seule année) : année de début d'un marché sans échéance connue, gardé s'il a moins de cinq ans
  liste.forEach((e, i) => { const enVigueur = e.fin != null && (e.fin !== e.debut ? e.fin >= annee : e.debut >= annee - 4);
    if (i === 0 || (enVigueur && e.debut !== liste[0].debut)) retenus.push(e); });
}

const nouveaux = [], majExistants = {};
for (const e of retenus) {
  const stade = STADES.find(([, rx]) => e.dossiers.some(d => rx.test(d))) || ['sourcing', null, 'Préparation (sourcing, groupe de travail)'];
  const ref = (String(e.periode + ' ' + e.famille + ' ' + e.dossiers.join(' ')).match(/\b(?:PPE|AL|AM|SGH)\d{3}\b/) || [''])[0];
  const periode = e.debut ? (e.fin && e.fin !== e.debut ? `${e.debut}-${e.fin}` : String(e.debut)) : '';
  const secteur = /Invest/.test(e.perimetre) ? 'investissements' : 'logistique';
  const nomFamille = NOMS[e.famille] || e.famille.replace(/_/g, ' ');
  const precision = /RP_Patient/i.test(e.periode) ? ' — formation des patients' : /Cyber/i.test(e.periode) && /Assurances/.test(e.famille) ? ' — cyber' : /\bRC\b/.test(e.periode) ? ' — responsabilité civile' : '';
  const tags = [periode, ref, stade[2], 'Relevé serveur'].filter(Boolean);
  const idExistant = EXISTANTS[e.famille + '|' + e.periode];
  if (idExistant) { majExistants[idExistant] = { statut: stade[0], ...(ref ? { reference: ref } : {}), tagsServeur: tags }; continue; }
  nouveaux.push({
    id: 'srv-' + slug(e.famille + ' ' + e.periode), reference: ref, nom: nomFamille + precision + (periode ? ` ${periode}` : ''), secteur,
    description: `${stade[2]} (stade déduit des dossiers du serveur le ${dateReleve.split('-').reverse().join('/')}, à valider).`,
    statut: stade[0], dateOuverture: '', dateLimiteDepot: '', dateAttributionPrevue: '', responsable: '',
    service: secteur === 'investissements' ? 'Investissements' : 'Logistique', nbLots: 0, nbOffresRecues: 0, hasAnalyse: true, hasReporting: false,
    budgetEstime: '', progression: { sourcing: 10, ouvert: 30, analyse: 55, attribution: 80, reporting: 100 }[stade[0]], tags,
  });
}
nouveaux.sort((a, b) => a.secteur.localeCompare(b.secteur) || a.nom.localeCompare(b.nom, 'fr'));
const sortie = `// Généré par scripts/generer-marches-serveur.mjs le ${dateReleve} — ne pas modifier à la main.
// Marchés relevés dans les dossiers du serveur des achats (investissements biomédicaux et logistique).
// Le statut est déduit des noms de sous-dossiers (DCE, Offres, Notifications, Suivi…) : à valider par l'équipe.

/** Marchés présents sur le serveur et absents de la liste historique de PRISM. */
export const MARCHES_SERVEUR = ${JSON.stringify(nouveaux, null, 2)};

/** Mise à jour du stade des marchés déjà connus de PRISM, par identifiant. */
export const MAJ_MARCHES_EXISTANTS = ${JSON.stringify(majExistants, null, 2)};
`;
fs.writeFileSync('src/data/marchesServeur.js', sortie);
console.log(`${nouveaux.length} marchés ajoutés, ${Object.keys(majExistants).length} marchés existants mis à jour.`);
for (const m of nouveaux) console.log(`  + [${m.secteur.slice(0, 5)}] ${m.nom.padEnd(64)} ${m.reference.padEnd(7)} ${m.statut}`);
for (const [id, v] of Object.entries(majExistants)) console.log(`  ~ ${id.padEnd(20)} → ${v.statut}`);
