#!/usr/bin/env node
/**
 * Mesure l'accord entre la détection par mots-clés du module d'analyse et
 * l'analyse de Claude (prise comme référence), sur un dossier d'offres.
 *
 *   node --no-warnings scripts/eval-claude-vs-module.mjs "<dossier des offres>" [--cache claude.json] [--ecarts ecarts.json]
 *
 * --cache  : réutilise (ou enregistre) la réponse de Claude, pour rejouer la
 *            mesure après une modification des règles sans rappeler Claude.
 * --ecarts : enregistre le détail des écarts (fichier retenu par Claude,
 *            fichiers qui ont déclenché la règle du module).
 * Seuls les noms de fichiers sont transmis à Claude.
 */
import { build } from 'esbuild';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { groupFiles, compact } from '../src/utils/classementClcc.js';
import { analyseWithClaude, verifierAvecClaude, decouperFournisseurs } from './lib/claude-classify.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const opt = k => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : null; };
const dossier = argv.find(a => !a.startsWith('--') && a !== opt('cache') && a !== opt('ecarts') && a !== opt('csv') && a !== opt('detail'));
if (!dossier) { console.error('Usage : node scripts/eval-claude-vs-module.mjs "<dossier des offres>" [--cache f.json] [--ecarts f.json]'); process.exit(1); }

// ── Charge le vrai moteur du module (prévu pour le navigateur) dans Node ──
const bundle = path.join(os.tmpdir(), `prism-moteur-${process.pid}.mjs`);
await build({
  stdin: { contents: "export { scanAnnuaire, detectDocs } from './src/utils/analyseFolder.js'; export { DEFAULT_ANALYSE_CONFIG } from './src/data/mockData.js';", resolveDir: repo, loader: 'js' },
  bundle: true, platform: 'node', format: 'esm', outfile: bundle, logLevel: 'silent',
  loader: { '.png': 'empty', '.jpg': 'empty', '.svg': 'empty', '.css': 'empty' },
  banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" },
  plugins: [{ name: 'navigateur', setup(b) {
    b.onResolve({ filter: /\?url$/ }, a => ({ path: a.path, namespace: 'vide' }));
    b.onLoad({ filter: /.*/, namespace: 'vide' }, a => ({ contents: /pdf\.worker/.test(a.path) ? 'export default ' + JSON.stringify(pathToFileURL(path.join(repo, 'node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs')).href) : 'export default ""' }));
    b.onResolve({ filter: /^pdfjs-dist\/build\/pdf\.mjs$/ }, () => ({ path: path.join(repo, 'node_modules/pdfjs-dist/legacy/build/pdf.mjs') }));
    b.onResolve({ filter: /^mammoth\/mammoth\.browser$/ }, () => ({ path: 'mammoth-node', namespace: 'mam' }));
    b.onLoad({ filter: /.*/, namespace: 'mam' }, () => ({ resolveDir: repo, contents: "import m from 'mammoth/lib/index.js'; const conv = o => (o && o.arrayBuffer ? { ...o, buffer: Buffer.from(o.arrayBuffer) } : o); export default { ...m, extractRawText: (o, x) => m.extractRawText(conv(o), x), convertToHtml: (o, x) => m.convertToHtml(conv(o), x) };" }));
  } }],
});
for (const k of ['DOMMatrix', 'ImageData', 'Path2D']) globalThis[k] ??= class {};
const silence = fn => async (...a) => { const [w, e] = [console.warn, console.error]; console.warn = console.error = () => {}; try { return await fn(...a); } finally { console.warn = w; console.error = e; } };
const { scanAnnuaire, detectDocs, DEFAULT_ANALYSE_CONFIG } = await import(pathToFileURL(bundle));
await fs.rm(bundle, { force: true });

const dirHandle = p => ({ kind: 'directory', name: path.basename(p),
  async *entries() { for (const e of await fs.readdir(p, { withFileTypes: true })) yield [e.name, e.isDirectory() ? dirHandle(path.join(p, e.name)) : fileHandle(path.join(p, e.name))]; },
  async getDirectoryHandle(n) { return dirHandle(path.join(p, n)); } });
const fileHandle = p => ({ kind: 'file', name: path.basename(p),
  async getFile() { const b = await fs.readFile(p); return { name: path.basename(p), size: b.length, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length), text: async () => b.toString('utf8') }; } });

// ── 1. Module ──
const { rows, docLabels } = await silence(scanAnnuaire)(dirHandle(path.resolve(dossier)), { ...DEFAULT_ANALYSE_CONFIG, docLabels: [...DEFAULT_ANALYSE_CONFIG.docLabels] }, () => {});
// Hors comparaison : pièces dont l'état vient du contenu des classeurs (prix, onglet d'optimisation)
const pieces = docLabels.filter(l => !/^Lot \d+$/i.test(l) && l !== 'Lots positionnés' && l !== 'Optim. Tarifaire');
const lots = docLabels.map(l => (l.match(/^Lot (\d+)$/i) || [])[1]).filter(Boolean).map(n => ({ num: parseInt(n, 10) }));

// --module-seul : affiche ce que le module détecte, sans appeler Claude (rien ne sort du poste)
if (argv.includes('--module-seul')) {
  console.log(`${path.basename(dossier)} — ${rows.length} fournisseurs, ${pieces.length} pièces, lots : ${lots.map(l => l.num).join(', ') || 'aucun'}`);
  for (const r of rows) {
    const ok = pieces.filter(l => /^(x|vide|partiel)/i.test(String(r[l] || '').trim()));
    const lp = lots.map(l => `${l.num}:${String(r['Lot ' + l.num] || '-').slice(0, 12)}`).filter(x => !/:(-|non)/i.test(x)).join(' ');
    console.log(`  ${String(r['Nom fournisseur']).padEnd(30)} ${String(ok.length).padStart(2)}/${pieces.length} pièces | lots ${lp || '—'} | contact ${Object.entries(r).filter(([k, v]) => /mail|nom contact|^nom$|pr[ée]nom|t[ée]l|fonction/i.test(k) && v).map(([k, v]) => String(v).slice(0, 28)).join(' / ') || '—'}`);
  }
  // --detail <nom> : toutes les colonnes d'un fournisseur (diagnostic)
  if (opt('detail')) for (const r of rows.filter(r => compact(r['Nom fournisseur']).includes(compact(opt('detail'))))) console.log(JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => !k.startsWith('_') || k === '_lotStatus')), null, 0));
  process.exit(0);
}

// ── 2. Claude ──
const walk = async (d, rel = '') => { const o = []; for (const e of await fs.readdir(d, { withFileTypes: true })) { if (e.name.startsWith('~') || e.name.startsWith('.')) continue; const r = rel ? rel + '/' + e.name : e.name; if (e.isDirectory()) o.push(...await walk(path.join(d, e.name), r)); else o.push(r); } return o; };
const groupes = new Map();
for (const it of groupFiles(await walk(path.resolve(dossier)))) {
  if (!it.fournisseur) continue;
  const k = compact(it.fournisseur);
  if (!groupes.has(k)) groupes.set(k, { nom: it.fournisseur, fichiers: [] });
  groupes.get(k).fichiers.push(it.path);
}
let claude = {};
const cache = opt('cache');
if (cache && existsSync(cache)) claude = JSON.parse(await fs.readFile(cache, 'utf8'));
// Reprise : seuls les fournisseurs absents du cache sont (ré)analysés ; le cache est écrit après chaque appel.
// --relire-gros : réanalyse les dossiers de plus de 200 fichiers (lus en un seul appel, donc incomplètement, par les anciennes versions)
if (argv.includes('--relire-gros')) for (const [k, f] of groupes) if (f.fichiers.length > 200 && claude[k] && !claude[k].decoupe) delete claude[k];
const restants = [...groupes.entries()].filter(([k]) => !claude[k]).map(([, f]) => f);
if (restants.length) {
  const paquets = decouperFournisseurs(restants, 200);
  const attendu = {}, recu = {}, enCours = {};
  for (const p of paquets) for (const f of p) attendu[f.nom] = (attendu[f.nom] || 0) + 1;
  for (let i = 0; i < paquets.length; i++) {
    process.stderr.write(`Claude ${i + 1}/${paquets.length}…\n`);
    let res;
    try { res = await analyseWithClaude({ marche: path.basename(dossier), pieces, fournisseurs: paquets[i] }); }
    catch (e) { process.stderr.write(`  échec (${e.message}), nouvel essai…\n`); res = await analyseWithClaude({ marche: path.basename(dossier), pieces, fournisseurs: paquets[i] }); }
    const parNom = Object.fromEntries(res.map(r => [r.fournisseur, r]));
    for (const f of paquets[i]) {
      const r = parNom[f.nom] || { pieces: [], remarques: [] };
      const e = (enCours[f.nom] ??= { pieces: {}, remarques: [], decoupe: attendu[f.nom] > 1 });
      // Fusion des parts d'un même fournisseur : « fourni » l'emporte sur « douteux »
      for (const p of r.pieces) if (!e.pieces[p.piece] || (e.pieces[p.piece].etat !== 'fourni' && p.etat === 'fourni')) e.pieces[p.piece] = p;
      e.remarques.push(...(r.remarques || []));
      recu[f.nom] = (recu[f.nom] || 0) + 1;
      if (recu[f.nom] === attendu[f.nom]) claude[compact(f.nom)] = e; // un dossier n'entre au cache qu'une fois toutes ses parts lues
    }
    if (cache) await fs.writeFile(cache, JSON.stringify(claude, null, 1));
  }
}

// ── 2 bis. Contre-vérification : pièces vues par le module et non retenues par Claude ──
const estPresent = v => /^(x|vide|partiel)/i.test(String(v || '').trim());
const regle = l => l.replace(/^AE Lot \d+$/, 'ATTRI1 / Acte Engagement');
if (!argv.includes('--sans-verification')) {
  const cas = [];
  for (const r of rows) {
    const k = compact(r['Nom fournisseur']);
    const cle = claude[k] ? k : Object.keys(claude).find(x => x.includes(k) || k.includes(x));
    const avis = claude[cle], groupe = groupes.get(cle);
    if (!avis || !groupe) continue;
    avis.verifs ??= {};
    for (const l of pieces) {
      if (/^AE Lot \d+$/.test(l) || avis.pieces[l] || avis.verifs[l] || !estPresent(r[l])) continue;
      const fichiers = groupe.fichiers.filter(f => detectDocs([{ path: f, name: f.split('/').pop() }], lots)[regle(l)]).slice(0, 6);
      if (fichiers.length) cas.push({ cle, fournisseur: groupe.nom, piece: l, fichiers });
    }
  }
  for (let i = 0; i < cas.length; i += 60) {
    const lot = cas.slice(i, i + 60);
    process.stderr.write(`Contre-vérification ${Math.floor(i / 60) + 1}/${Math.ceil(cas.length / 60)} (${lot.length} cas)…\n`);
    let res = [];
    try { res = await verifierAvecClaude({ marche: path.basename(dossier), cas: lot }); } catch (e) { process.stderr.write(`  échec (${e.message})\n`); continue; }
    for (const v of res) {
      const c = lot.find(x => x.fournisseur === v.fournisseur && x.piece === v.piece); if (!c) continue;
      claude[c.cle].verifs[v.piece] = v.etat;
      if (v.etat !== 'absent') claude[c.cle].pieces[v.piece] = { piece: v.piece, etat: v.etat, fichier: v.fichier, raison: v.raison, verifie: true };
    }
    if (cache) await fs.writeFile(cache, JSON.stringify(claude, null, 1));
  }
  const nb = Object.values(claude).reduce((s, v) => s + Object.values(v.verifs || {}).filter(x => x === 'fourni').length, 0);
  const tot = Object.values(claude).reduce((s, v) => s + Object.keys(v.verifs || {}).length, 0);
  if (tot) console.log(`Contre-vérification : ${tot} cas resoumis à Claude, ${nb} pièce(s) finalement reconnue(s) par Claude.`);
}

// ── 3. Comparaison ──
const present = v => /^(x|vide|partiel)/i.test(String(v || '').trim());
const stats = {}; const ecarts = []; const cases = []; let accord = 0, total = 0, compares = 0;
const pseudo = new Map(); const alias = n => { if (!pseudo.has(n)) pseudo.set(n, 'F' + String(pseudo.size + 1).padStart(2, '0')); return pseudo.get(n); };
const connues = new Set(Object.values(claude).flatMap(v => Object.keys(v.pieces || {})));
for (const r of rows) {
  const k = compact(r['Nom fournisseur']);
  const cle = claude[k] ? k : Object.keys(claude).find(x => x.includes(k) || k.includes(x));
  const avis = claude[cle]; const groupe = groupes.get(cle);
  if (!avis) continue;
  compares++;
  for (const l of pieces) {
    const c = avis.pieces[l];
    // Colonne « AE Lot N » citée par aucun fournisseur dans la réponse en cache (lot découvert depuis) : pas de référence, on ne compte pas
    if ((!c && /^AE Lot \d+$/.test(l) && !connues.has(l)) || c?.etat === 'douteux') continue;
    const m = present(r[l]), ref = c?.etat === 'fourni';
    stats[l] ??= { vp: 0, manque: 0, trop: 0, vn: 0 };
    total++;
    cases.push([alias(r['Nom fournisseur']), l, m ? 1 : 0, ref ? 1 : 0, m === ref ? 1 : 0]);
    if (m === ref) { accord++; stats[l][m ? 'vp' : 'vn']++; continue; }
    if (ref) { stats[l].manque++; ecarts.push({ type: 'manque', piece: l, fournisseur: r['Nom fournisseur'], fichierClaude: c.fichier }); }
    else {
      stats[l].trop++;
      const declencheurs = (groupe?.fichiers || []).filter(f => detectDocs([{ path: f, name: f.split('/').pop() }], lots)[l.replace(/^AE Lot \d+$/, 'ATTRI1 / Acte Engagement')] ).slice(0, 4);
      ecarts.push({ type: 'trop', piece: l, fournisseur: r['Nom fournisseur'], declencheurs });
    }
  }
}
console.log(`\n${path.basename(dossier)} — ${rows.length} fournisseurs (${compares} comparés), ${pieces.length} pièces`);
console.log(`Accord module / Claude : ${accord}/${total} cases = ${(100 * accord / total).toFixed(1)} %`);
console.log('\nPièce'.padEnd(34) + 'manquées  en trop   (le module ne voit pas / voit à tort, par rapport à Claude)');
for (const [l, s] of Object.entries(stats).filter(([, s]) => s.manque + s.trop).sort((a, b) => (b[1].manque + b[1].trop) - (a[1].manque + a[1].trop))) {
  console.log('  ' + l.padEnd(32) + String(s.manque).padStart(5) + String(s.trop).padStart(9));
}
if (opt('ecarts')) await fs.writeFile(opt('ecarts'), JSON.stringify(ecarts, null, 1));
// --csv : une ligne par case, fournisseurs pseudonymisés (F01…), pour les données de thèse
if (opt('csv')) {
  const vp = cases.filter(c => c[2] && c[3]).length, fp = cases.filter(c => c[2] && !c[3]).length, fn = cases.filter(c => !c[2] && c[3]).length;
  const entete = `# ${path.basename(dossier)} | ${rows.length} fournisseurs | accord ${(100 * accord / total).toFixed(2)} % | precision ${(100 * vp / (vp + fp)).toFixed(2)} % | rappel ${(100 * vp / (vp + fn)).toFixed(2)} %`;
  await fs.writeFile(opt('csv'), [entete, 'fournisseur;piece;module;claude;accord', ...cases.map(c => c.join(';'))].join('\n'), 'utf8');
  console.log(`CSV : ${cases.length} cases, précision ${(100 * vp / (vp + fp)).toFixed(1)} %, rappel ${(100 * vp / (vp + fn)).toFixed(1)} %`);
}
