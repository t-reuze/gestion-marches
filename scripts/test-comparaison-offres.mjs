// Usage : node --no-warnings scripts/test-comparaison-offres.mjs "<dossier d'offres>" […]
// Exécute hors navigateur l'étape « Comparer les offres » : prix (BPU), questionnaire technique, questionnaire RSE.
import fs from 'node:fs/promises'; import path from 'node:path'; import os from 'node:os'; import { build } from 'esbuild'; import { pathToFileURL } from 'node:url';
const repo = process.cwd(); const out = path.join(os.tmpdir(), 'prism-pipe.mjs');
await build({ stdin: { contents: "export * from './src/utils/analysePipeline/index.js'; export { arborescenceNormalisee } from './src/utils/normaliserOffres.js';", resolveDir: repo, loader: 'js' }, bundle: true, platform: 'node', format: 'esm', outfile: out, logLevel: 'silent',
  banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" },
  plugins: [{ name: 's', setup(b) { b.onResolve({ filter: /\?url$/ }, a => ({ path: a.path, namespace: 'v' })); b.onLoad({ filter: /.*/, namespace: 'v' }, () => ({ contents: 'export default ""' }));
    b.onResolve({ filter: /^pdfjs-dist\/build\/pdf\.mjs$/ }, () => ({ path: path.join(repo, 'node_modules/pdfjs-dist/legacy/build/pdf.mjs') }));
    b.onResolve({ filter: /^mammoth\/mammoth\.browser$/ }, () => ({ path: path.join(repo, 'node_modules/mammoth/lib/index.js') })); } }] });
for (const k of ['DOMMatrix', 'ImageData', 'Path2D']) globalThis[k] ??= class {};
const mem = new Map(); globalThis.localStorage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: k => mem.delete(k), key: i => [...mem.keys()][i], get length() { return mem.size; } };
const [w, e, l] = [console.warn, console.error, console.log]; console.warn = console.error = console.log = () => {};
const m = await import(pathToFileURL(out));
const dirHandle = p => ({ kind: 'directory', name: path.basename(p), async *entries() { for (const x of await fs.readdir(p, { withFileTypes: true })) yield [x.name, x.isDirectory() ? dirHandle(path.join(p, x.name)) : fileHandle(path.join(p, x.name))]; },
  async getDirectoryHandle(n) { const q = path.join(p, n); try { if ((await fs.stat(q)).isDirectory()) return dirHandle(q); } catch {} const er = new Error('NotFound'); er.name = 'NotFoundError'; throw er; } });
const fileHandle = p => ({ kind: 'file', name: path.basename(p), async getFile() { const b = await fs.readFile(p); return { name: path.basename(p), size: b.length, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length), text: async () => b.toString('utf8') }; } });
const P = s => process.stdout.write(s + '\n');
for (const d of process.argv.slice(2)) {
  P(`\n######## ${path.basename(path.dirname(d))}/${path.basename(d)}`);
  try { const racine = (await m.arborescenceNormalisee(dirHandle(d))).racine; const bpu = await m.processBpuFolder(racine, 'test', () => {}); P(`PRIX (BPU) : ${bpu.length} fournisseur(s)`);
    for (const r of bpu.slice(0, 40)) { const lots = Object.entries(r.lots || {}).map(([n, x]) => `Lot${n}=${x.meta?.stats?.filled ?? '?'}/${x.meta?.stats?.total ?? '?'}${(x.meta?.missingFields || []).length ? ' manque:' + x.meta.missingFields.join('+') : ''}`).join(' '); P(`  ${String(r.fournisseur).padEnd(30)} confiance ${Math.round((r.meta?.overallConfidence || 0) * 100)}%  ${lots || '(aucun lot lu)'}`); } }
  catch (er) { P('PRIX (BPU) ERREUR : ' + (er?.stack || er).toString().split('\n').slice(0, 3).join(' | ')); }
  for (const [sub, type] of [['QT', 'QT'], ['RSE', 'RSE']]) {
    try { const q = await m.processQuestionnaireFolder((await m.arborescenceNormalisee(dirHandle(d))).racine, sub, type, 'test', () => {}); P(`${type} : ${q.length} fournisseur(s)`);
      for (const r of q.slice(0, 40)) { const s = Object.values(r.sections || {}); const tot = s.reduce((a, x) => a + (x.stats?.total || 0), 0), rep = s.reduce((a, x) => a + (x.stats?.answered || 0), 0); P(`  ${String(r.fournisseur).padEnd(30)} confiance ${Math.round((r.meta?.overallConfidence || 0) * 100)}%  ${rep}/${tot} réponses (${s.length} sections)`); } }
    catch (er) { P(`${type} ERREUR : ` + (er?.stack || er).toString().split('\n').slice(0, 3).join(' | ')); }
  }
}
