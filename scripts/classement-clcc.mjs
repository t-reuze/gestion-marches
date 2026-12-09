#!/usr/bin/env node
/**
 * Classement d'un dossier de marché dans l'organisation du SharePoint des CLCC.
 *
 * Même moteur que l'onglet « Classement CLCC » de PRISM (src/utils/classementClcc.js),
 * avec en option le lien Claude Code (`claude -p`) pour les fichiers non reconnus.
 *
 * Simulation (par défaut, n'écrit rien) :
 *   node scripts/classement-clcc.mjs --source "I:\...\10-Offres" \
 *        --marche "PPE033_Radiothérapie Accélérateurs" --famille Investissements \
 *        --titulaires "Varian,Elekta,Accuray" --claude
 *
 * Copie réelle (bibliothèque SharePoint synchronisée par OneDrive) :
 *   ... --lib "C:\Users\<moi>\UNICANCER\Marchés Unicancer - test" --clcc all --apply
 *
 * Options :
 *   --source <dossier>      dossier des offres classé par l'acheteur (obligatoire)
 *   --marche <nom>          dossier du marché dans le SharePoint, code en tête (obligatoire)
 *   --famille <nom>         Investissements (défaut) | Logistique | R&D
 *   --modele <nom>          harmonise (défaut : Offre / Notification / Avenants) | historique
 *   --titulaires <a,b,c>    fournisseurs retenus ; seuls eux sont diffusés
 *   --claude                fait classer par `claude -p` les fichiers non reconnus
 *   --lib <dossier>         bibliothèque « Marchés attribués » synchronisée
 *   --clcc <all|a,b>        centres destinataires (début du nom suffisant : "Lyon,Paris")
 *   --apply                 copie réellement (sinon simulation)
 *   --ecraser               remplace les fichiers déjà présents (défaut : non)
 *   --sans-creation         ne crée pas les dossiers manquants
 *   --plan <fichier.json>   enregistre le plan ; --journal <fichier.csv> le journal
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  groupFiles, listFournisseurs, buildPlan, executePlan, isClccFolder,
  compact, norm, journalToCsv, resumeJournal, FAMILLES, MODELES, MODELE_DEFAUT, estProtege,
} from '../src/utils/classementClcc.js';
import { classifyWithClaude } from './lib/claude-classify.mjs';

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2);
    a[k] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return a;
}

async function walk(dir, rel = '') {
  const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    if (e.name.startsWith('~') || e.name.startsWith('.') || /^(desktop\.ini|thumbs\.db)$/i.test(e.name)) continue;
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) out.push(...await walk(path.join(dir, e.name), r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

const nodeAdapter = source => ({
  listDirs: async dir => (await fs.readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name),
  getDir: async (dir, name, create) => {
    const p = path.join(dir, name);
    if (create) { await fs.mkdir(p, { recursive: true }); return p; }
    return fs.stat(p).then(s => (s.isDirectory() ? p : null), () => null);
  },
  fileExists: (dir, name) => fs.access(path.join(dir, name)).then(() => true, () => false),
  copy: (rel, dir, name) => fs.copyFile(path.join(source, rel), path.join(dir, name)),
});

const args = parseArgs(process.argv.slice(2));
if (!args.source || !args.marche) {
  console.error('Usage : node scripts/classement-clcc.mjs --source <dossier> --marche <CODE_Nom> [--famille …] [--titulaires a,b] [--claude] [--lib <dossier> --clcc all] [--apply]');
  process.exit(1);
}
const famille = args.famille || FAMILLES[0];
const modele = args.modele || MODELE_DEFAUT;
if (!MODELES[modele]) { console.error(`Modèle inconnu : ${modele} (choix : ${Object.keys(MODELES).join(', ')})`); process.exit(1); }
const source = path.resolve(args.source);

const items = groupFiles(await walk(source));
const fournisseurs = listFournisseurs(items);
const voulus = String(args.titulaires || '').split(',').map(s => s.trim()).filter(Boolean);
const titulaires = fournisseurs.filter(f => voulus.some(v => compact(v) === f.key)).map(f => f.key);
const inconnus = voulus.filter(v => !fournisseurs.some(f => f.key === compact(v)));

console.log(`\nSource : ${source}`);
console.log(`${items.length} fichiers, ${fournisseurs.length} fournisseurs : ${fournisseurs.map(f => f.nom).join(', ')}`);
if (inconnus.length) console.log(`⚠ Titulaires introuvables dans le dossier : ${inconnus.join(', ')}`);
if (!titulaires.length) console.log('⚠ Aucun titulaire indiqué (--titulaires) : seules les pièces communes seront diffusées.');

let overrides = {};
let plan = buildPlan(items, { titulaires, overrides, modele });
if (args.claude) {
  const douteux = plan.filter(l => l.confiance === 'defaut' && (l.statut === 'a-diffuser' || l.statut === 'sans-fournisseur'));
  if (douteux.length) {
    console.log(`\nclaude -p : classement de ${douteux.length} fichier(s) non reconnu(s) (noms de fichiers uniquement)…`);
    const res = await classifyWithClaude({ marche: args.marche, files: douteux.map((l, i) => ({ id: i, fournisseur: l.fournisseur, path: l.path })) });
    for (const r of res) {
      const l = douteux[r.id];
      if (l) overrides[l.path] = { rubrique: r.rubrique, sous: r.sous, ordre: r.ordre, raison: r.raison, source: 'claude' };
    }
    plan = buildPlan(items, { titulaires, overrides, modele });
    console.log(`claude -p : ${res.length} fichier(s) classé(s).`);
  } else console.log('\nclaude -p : aucun fichier douteux, appel inutile.');
}

const parStatut = {};
for (const l of plan) parStatut[l.statut] = (parStatut[l.statut] || 0) + 1;
console.log(`\nStructure : ${MODELES[modele].label}`);
console.log('Plan de classement :', parStatut);
const parDossier = {};
for (const l of plan.filter(x => x.dest)) { const d = l.dest.slice(0, -1).join('/'); parDossier[d] = (parDossier[d] || 0) + 1; }
for (const [d, n] of Object.entries(parDossier).sort()) console.log(`  ${String(n).padStart(4)}  ${d}`);
const restants = plan.filter(l => l.confiance === 'defaut' && l.statut === 'a-diffuser');
if (restants.length) console.log(`  (${restants.length} fichier(s) rangé(s) par défaut en « Technique » — à relire${args.claude ? '' : ', ou relancer avec --claude'})`);
if (args.plan) { await fs.writeFile(args.plan, JSON.stringify({ marche: args.marche, famille, modele, source, plan }, null, 2)); console.log(`Plan enregistré : ${args.plan}`); }

if (!args.lib) { console.log('\nPas de --lib : arrêt après le plan (rien n\'a été copié).\n'); process.exit(0); }

const libRoot = path.resolve(args.lib);
if (estProtege(libRoot)) { console.error('Refus : le dossier « Centrale d\'achats » est en lecture seule et ne peut pas être une destination.'); process.exit(1); }
const tous = (await nodeAdapter(source).listDirs(libRoot)).filter(isClccFolder).sort();
const demande = String(args.clcc === true || !args.clcc ? 'all' : args.clcc);
const clccs = demande === 'all' ? tous : tous.filter(c => demande.split(',').some(d => norm(c).startsWith(norm(d.trim()))));
if (!clccs.length) { console.error(`Aucun centre ne correspond à --clcc ${demande} dans ${libRoot}`); process.exit(1); }

const dryRun = !args.apply;
console.log(`\n${dryRun ? 'SIMULATION' : 'COPIE'} vers ${clccs.length} centre(s) — ${libRoot}`);
const journal = await executePlan({
  adapter: nodeAdapter(source), libRoot, clccs, famille, marche: args.marche, plan, modele,
  dryRun, creer: !args['sans-creation'], ecraser: !!args.ecraser,
  onProgress: c => process.stdout.write(`  ${c}\n`),
});
console.log('\nRésultat :', resumeJournal(journal));
for (const j of journal.filter(x => /^(erreur|à router)/.test(x.statut)).slice(0, 20)) console.log(`  ⚠ ${j.clcc} — ${j.destination} — ${j.statut}`);
if (args.journal) { await fs.writeFile(args.journal, journalToCsv(journal)); console.log(`Journal enregistré : ${args.journal}`); }
if (dryRun) console.log('\nSimulation uniquement. Ajoutez --apply pour copier réellement.\n');
