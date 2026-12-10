// Usage : node --no-warnings scripts/jeu-epreuve-mesurer.mjs "<dossier 1>" ["<dossier 2>" …]
// Mesure le module d'analyse sur des jeux créés par jeu-epreuve-generer.mjs (vérité connue fichier par fichier).
import fs from 'node:fs/promises'; import path from 'node:path'; import os from 'node:os'; import { build } from 'esbuild'; import { pathToFileURL } from 'node:url';
import { compact } from '../src/utils/classementClcc.js';
const repo = process.cwd(); const out = path.join(os.tmpdir(), 'prism-synth.mjs');
await build({ stdin: { contents: "export { scanAnnuaire, detectDocs } from './src/utils/analyseFolder.js'; export { DEFAULT_ANALYSE_CONFIG } from './src/data/mockData.js';", resolveDir: repo, loader: 'js' }, bundle: true, platform: 'node', format: 'esm', outfile: out, logLevel: 'silent',
  loader: { '.png': 'empty', '.jpg': 'empty', '.svg': 'empty', '.css': 'empty' }, banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" },
  plugins: [{ name: 's', setup(b) { b.onResolve({ filter: /\?url$/ }, a => ({ path: a.path, namespace: 'v' })); b.onLoad({ filter: /.*/, namespace: 'v' }, () => ({ contents: 'export default ""' }));
    b.onResolve({ filter: /^pdfjs-dist\/build\/pdf\.mjs$/ }, () => ({ path: path.join(repo, 'node_modules/pdfjs-dist/legacy/build/pdf.mjs') }));
    b.onResolve({ filter: /^mammoth\/mammoth\.browser$/ }, () => ({ path: path.join(repo, 'node_modules/mammoth/lib/index.js') })); } }] });
for (const k of ['DOMMatrix', 'ImageData', 'Path2D']) globalThis[k] ??= class {};
const [w, e] = [console.warn, console.error]; console.warn = console.error = () => {};
const m = await import(pathToFileURL(out));
const dirHandle = p => ({ kind: 'directory', name: path.basename(p), async *entries() { for (const x of await fs.readdir(p, { withFileTypes: true })) yield [x.name, x.isDirectory() ? dirHandle(path.join(p, x.name)) : fileHandle(path.join(p, x.name))]; }, async getDirectoryHandle(n) { return dirHandle(path.join(p, n)); } });
const fileHandle = p => ({ kind: 'file', name: path.basename(p), async getFile() { const b = await fs.readFile(p); return { name: path.basename(p), size: b.length, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length), text: async () => b.toString('utf8') }; } });
const present = v => /^(x|vide|partiel)/i.test(String(v || '').trim());
let TP = 0, FP = 0, FN = 0, TN = 0; const err = [];
for (const racine of process.argv.slice(2)) {
  const verite = JSON.parse(await fs.readFile(racine + '_verite.json', 'utf8'));
  const cfg = { ...m.DEFAULT_ANALYSE_CONFIG, docLabels: [...m.DEFAULT_ANALYSE_CONFIG.docLabels] };
  const { rows } = await m.scanAnnuaire(dirHandle(racine), cfg, () => {});
  const labels = m.DEFAULT_ANALYSE_CONFIG.docLabels.filter(l => l !== 'Optim. Tarifaire');
  let tp = 0, fp = 0, fn = 0, tn = 0;
  for (const f of verite.fournisseurs) {
    const r = rows.find(x => compact(x['Nom fournisseur']) === compact(f.nom)) || rows.find(x => compact(f.nom).includes(compact(x['Nom fournisseur'])) || compact(x['Nom fournisseur']).includes(compact(f.nom)));
    if (!r) { err.push(`${path.basename(racine)} : fournisseur non retrouvé « ${f.nom} »`); continue; }
    for (const l of labels) {
      const ref = f.fichiers.some(x => x.piece === l);
      const mod = l.startsWith('ATTRI1') ? (present(r[l]) || Object.keys(r).some(k => /^AE Lot/.test(k) && present(r[k]))) : present(r[l]);
      if (ref && mod) tp++; else if (!ref && !mod) tn++;
      else if (ref) { fn++; err.push(`manque ${l.padEnd(26)} ${f.nom.slice(0, 18).padEnd(18)} ${f.fichiers.filter(x => x.piece === l).map(x => x.chemin).join(' ; ').slice(0, 110)}`); }
      else { fp++; const d = f.fichiers.filter(x => m.detectDocs([{ path: x.chemin, name: x.chemin.split('/').pop() }], [])[l === 'QT' ? 'QT (Annexe 1)' : l === 'BPU' ? 'BPU (Annexe 5)' : l]).map(x => `${x.chemin} [${x.piece}]`); err.push(`trop   ${l.padEnd(26)} ${f.nom.slice(0, 18).padEnd(18)} ${d.join(' ; ').slice(0, 130)}`); }
    }
  }
  const n = tp + fp + fn + tn; process.stdout.write(`${path.basename(racine)} : ${rows.length} fournisseurs détectés, exactitude ${(100 * (tp + tn) / n).toFixed(1)} %  précision ${(100 * tp / (tp + fp)).toFixed(1)}  rappel ${(100 * tp / (tp + fn)).toFixed(1)}  (trop ${fp}, manque ${fn})\n`);
  TP += tp; FP += fp; FN += fn; TN += tn;
}
process.stdout.write(`TOTAL : exactitude ${(100 * (TP + TN) / (TP + FP + FN + TN)).toFixed(1)} %  précision ${(100 * TP / (TP + FP)).toFixed(1)}  rappel ${(100 * TP / (TP + FN)).toFixed(1)}\n` + err.sort().join('\n') + '\n');
