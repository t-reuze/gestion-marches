#!/usr/bin/env node
/**
 * Confronte la lecture des questionnaires techniques par le module à une lecture par Claude.
 *   node --no-warnings scripts/eval-questionnaires-claude.mjs "<dossier d'offres>" [--max 14] [--cache f.json]
 * Confidentialité : Claude ne reçoit QUE la première colonne de texte de chaque feuille (les questions du
 * modèle Unicancer) ; toutes les autres cellules, donc les réponses des candidats, sont remplacées par « R ».
 */
import fs from 'node:fs/promises'; import { existsSync } from 'node:fs'; import path from 'node:path'; import { build } from 'esbuild'; import { pathToFileURL } from 'node:url';
import XLSX from 'xlsx';
import { runClaude } from './lib/claude-classify.mjs';
const argv = process.argv.slice(2); const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const dossier = argv.find((a, i) => !a.startsWith('--') && !(argv[i - 1] || '').startsWith('--')); const MAX = parseInt(opt('max', '14'), 10); const cacheF = opt('cache');
const repo = process.cwd(); const out = path.join(repo, 'scripts', '_evq_b_tmp.mjs');
await build({ stdin: { contents: "export * from './src/utils/analysePipeline/index.js';", resolveDir: repo, loader: 'js' }, bundle: true, platform: 'node', format: 'esm', outfile: out, logLevel: 'silent',
  banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" },
  plugins: [{ name: 's', setup(b) { b.onResolve({ filter: /\?url$/ }, a => ({ path: a.path, namespace: 'v' })); b.onLoad({ filter: /.*/, namespace: 'v' }, () => ({ contents: 'export default ""' }));
    b.onResolve({ filter: /^pdfjs-dist\/build\/pdf\.mjs$/ }, () => ({ path: path.join(repo, 'node_modules/pdfjs-dist/legacy/build/pdf.mjs') }));
    b.onResolve({ filter: /^mammoth\/mammoth\.browser$/ }, () => ({ path: path.join(repo, 'node_modules/mammoth/lib/index.js') })); } }] });
for (const k of ['DOMMatrix', 'ImageData', 'Path2D']) globalThis[k] ??= class {};
const mem = new Map(); globalThis.localStorage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: k => mem.delete(k) };
const [w0, e0] = [console.warn, console.error]; console.warn = console.error = () => {};
const m = await import(pathToFileURL(out)); await fs.rm(out, { force: true });
const fh = p => ({ kind: 'file', name: path.basename(p), async getFile() { const b = await fs.readFile(p); return { name: path.basename(p), size: b.length, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length) }; } });
const walk = async d => (await Promise.all((await fs.readdir(d, { withFileTypes: true })).map(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]))).flat();
const norm = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Un échantillon de feuilles : une par (nom de feuille, forme), en variant les fichiers
const fichiers = (await walk(dossier)).filter(f => /\.xlsx$/i.test(f) && !path.basename(f).startsWith('~') && /(?:^|[\s_\-])qtl?(?:[\s_\-.]|$)|questionnaire.?tech/i.test(path.basename(f)));
const feuilles = []; const vus = new Map();
// Lecture de tous les fichiers puis élagage des titres de rubrique (comparaison entre candidats), comme dans PRISM
const lus = [];
for (const f of fichiers) { try { const r = await m.processQuestionnaireFile(fh(f), path.relative(dossier, f).split(path.sep)[0] + ' - ' + path.basename(f), 'QT', 't'); r._f = f; lus.push(r); } catch { /* illisible */ } }
m.elaguerTitres(lus);
const pas = Math.max(1, Math.floor(lus.length / MAX));
for (let n = 0; n < lus.length && feuilles.length < MAX; n += pas) {
  const r = lus[n], f = r._f;
  const wb = XLSX.read(await fs.readFile(f));
  for (const sec of Object.values(r.sections)) {
    const cle = sec.sheetSource.replace(/\d+$/, '').trim();
    if ((vus.get(cle) || 0) >= 3 || feuilles.length >= MAX) continue;
    vus.set(cle, (vus.get(cle) || 0) + 1);
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[sec.sheetSource], { header: 1, defval: '' });
    const compte = {}; rows.forEach(l => { const j = l.findIndex(c => String(c).trim() !== ''); if (j >= 0) compte[j] = (compte[j] || 0) + 1; });
    const qc = +Object.entries(compte).sort((a, b) => b[1] - a[1])[0][0];
    const lignes = rows.map((l, i) => ({ i, q: String(l[qc] ?? '').replace(/\s+/g, ' ').trim(), autres: l.map((c, j) => j > qc ? (String(c).trim() ? 'R' : '·') : null).filter(x => x !== null).slice(0, 8).join(' ').replace(/( ·)+$/, '') }))
      .filter(x => x.q || /R/.test(x.autres));
    feuilles.push({ id: feuilles.length + 1, fichier: path.basename(f), feuille: sec.sheetSource, lu: path.relative(dossier, f).split(path.sep)[0].slice(0, 9), lignes, libre: !!sec.tableauLibre, module: sec.tableauLibre ? [] : sec.items.map(it => norm(it.question)), moduleRep: sec.tableauLibre ? 0 : sec.items.filter(it => String(it.reponse || '').trim()).length });
  }
}
console.warn = w0; console.error = e0;
const CONSIGNE = `Tu contrôles la lecture de questionnaires techniques d'appels d'offres (modèle Unicancer, format tableur).
Pour chaque feuille ci-dessous, chaque ligne est donnée sous la forme « n° | texte de la première colonne | cellules suivantes », où R = cellule remplie par le candidat et · = cellule vide (le contenu des réponses est masqué).
Détermine quelles lignes sont de VRAIES QUESTIONS posées au candidat (une demande à laquelle il doit répondre sur cette ligne).
Ne sont PAS des questions : le titre du document, le rappel du lot, les consignes (« Le Candidat… »), les titres de rubrique ou de sous-rubrique, la ligne d'en-tête d'un tableau (ex. « Formation initiale | R R R R » où les R sont des intitulés de colonnes), les lignes de continuation sans texte.
Une question sans réponse (aucune cellule R) reste une question.
Réponds UNIQUEMENT par un tableau JSON : [{"feuille": <id>, "questions": [<n° des lignes qui sont des questions>]}]`;
let claude = cacheF && existsSync(cacheF) ? JSON.parse(await fs.readFile(cacheF, 'utf8')) : null;
if (!claude) {
  claude = [];
  for (let i = 0; i < feuilles.length; i += 5) {
    const lot = feuilles.slice(i, i + 5);
    process.stderr.write(`Claude ${i / 5 + 1}/${Math.ceil(feuilles.length / 5)}…\n`);
    const corps = lot.map(f => `### Feuille ${f.id} — « ${f.feuille} »\n` + f.lignes.map(l => `${l.i} | ${l.q.slice(0, 160)} | ${l.autres}`).join('\n')).join('\n\n');
    const raw = await runClaude(`${CONSIGNE}\n\n${corps}\n`, { timeoutMs: 600000 });
    let t = raw; try { t = JSON.parse(raw).result ?? raw; } catch { /* texte brut */ }
    const a = String(t).match(/\[[\s\S]*\]/); if (a) claude.push(...JSON.parse(a[0]));
  }
  if (cacheF) await fs.writeFile(cacheF, JSON.stringify(claude));
}
let ok = 0, tot = 0;
for (const f of feuilles) {
  const c = claude.find(x => x.feuille === f.id); if (!c) continue;
  const parNum = new Map(f.lignes.map(l => [l.i, l]));
  const qClaude = c.questions.map(n => parNum.get(n)).filter(Boolean);
  const setC = new Set(qClaude.map(l => norm(l.q))), setM = new Set(f.module);
  const enTrop = [...setM].filter(x => !setC.has(x)), manque = [...setC].filter(x => !setM.has(x));
  const repClaude = qClaude.filter(l => /R/.test(l.autres)).length;
  tot++; if (!enTrop.length && !manque.length && repClaude === f.moduleRep) ok++;
  console.log(`${String(f.id).padStart(2)} ${f.lu.padEnd(9)} ${f.feuille.slice(0, 26).padEnd(26)} module ${String(f.module.length).padStart(3)} q / ${String(f.moduleRep).padStart(3)} rép. | Claude ${String(qClaude.length).padStart(3)} q / ${String(repClaude).padStart(3)} rép. | en trop ${enTrop.length}, manquantes ${manque.length}`);
  enTrop.slice(0, 3).forEach(x => console.log('      + module seul : ' + x.slice(0, 90)));
  manque.slice(0, 3).forEach(x => console.log('      - Claude seul : ' + x.slice(0, 90)));
}
console.log(`\nFeuilles identiques (mêmes questions, même nombre de réponses) : ${ok}/${tot}`);
