// Usage : node --no-warnings scripts/apercu-tableau-de-bord.mjs "<dossier d'offres>" "<sortie.html>"
// Rend l'étape « Pièces reçues » (tableau de bord) hors navigateur avec les données d'un dossier,
// pour en faire une capture d'écran (Edge sans fenêtre : msedge --headless=new --screenshot=… fichier.html).
import fs from 'node:fs/promises'; import path from 'node:path'; import { build } from 'esbuild'; import { pathToFileURL } from 'node:url';
const repo = process.cwd(); const out = path.join(repo, 'scripts', '_apercu_bundle_tmp.mjs');
await build({ stdin: { contents: "export { scanAnnuaire } from './src/utils/analyseFolder.js'; export { DEFAULT_ANALYSE_CONFIG } from './src/data/mockData.js'; export { default as Synthese } from './src/features/ao/SyntheseOffresTab.jsx'; export * as React from 'react'; export { renderToString } from 'react-dom/server';", resolveDir: repo, loader: 'js' },
  bundle: true, platform: 'node', format: 'esm', outfile: out, logLevel: 'silent', jsx: 'automatic', external: ['react', 'react-dom', 'react-dom/server', 'react/jsx-runtime'],
  loader: { '.png': 'empty', '.jpg': 'empty', '.svg': 'empty', '.css': 'empty' },
  banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" },
  plugins: [{ name: 's', setup(b) { b.onResolve({ filter: /\?url$/ }, a => ({ path: a.path, namespace: 'v' })); b.onLoad({ filter: /.*/, namespace: 'v' }, a => ({ contents: /pdf\.worker/.test(a.path) ? 'export default ' + JSON.stringify(pathToFileURL(path.join(repo, 'node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs')).href) : 'export default ""' }));
    b.onResolve({ filter: /^pdfjs-dist\/build\/pdf\.mjs$/ }, () => ({ path: path.join(repo, 'node_modules/pdfjs-dist/legacy/build/pdf.mjs') }));
    b.onResolve({ filter: /^mammoth\/mammoth\.browser$/ }, () => ({ path: 'mammoth-node', namespace: 'mam' }));
    b.onLoad({ filter: /.*/, namespace: 'mam' }, () => ({ resolveDir: repo, contents: "import m from 'mammoth/lib/index.js'; const conv = o => (o && o.arrayBuffer ? { ...o, buffer: Buffer.from(o.arrayBuffer) } : o); export default { ...m, extractRawText: (o, x) => m.extractRawText(conv(o), x), convertToHtml: (o, x) => m.convertToHtml(conv(o), x) };" })); } }] });
for (const k of ['DOMMatrix', 'ImageData', 'Path2D']) globalThis[k] ??= class {};
const mem = new Map(); globalThis.localStorage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: k => mem.delete(k) };
const e0 = console.error; console.warn = console.error = () => {};
const m = await import(pathToFileURL(out)); await fs.rm(out, { force: true });
const dirHandle = p => ({ kind: 'directory', name: path.basename(p), async *entries() { for (const x of await fs.readdir(p, { withFileTypes: true })) yield [x.name, x.isDirectory() ? dirHandle(path.join(p, x.name)) : fileHandle(path.join(p, x.name))]; }, async getDirectoryHandle(n) { return dirHandle(path.join(p, n)); } });
const fileHandle = p => ({ kind: 'file', name: path.basename(p), async getFile() { const b = await fs.readFile(p); return { name: path.basename(p), size: b.length, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length), text: async () => b.toString('utf8') }; } });
const [dossier, sortie] = process.argv.slice(2);
const { rows, docLabels } = await m.scanAnnuaire(dirHandle(dossier), { ...m.DEFAULT_ANALYSE_CONFIG, docLabels: [...m.DEFAULT_ANALYSE_CONFIG.docLabels] }, () => {});
console.error = e0;
const css = await fs.readFile(path.join(repo, 'src', 'index.css'), 'utf8').catch(() => '');
const html = m.renderToString(m.React.createElement(m.Synthese, { annuaire: rows, edits: {}, docLabels, marche: { id: 'apercu' }, dirHandle: null, setCell: () => {}, renderTableau: () => null }));
await fs.writeFile(sortie, `<!doctype html><meta charset="utf-8"><style>${css}</style><style>body{margin:20px}</style>` + html);
console.log(`${rows.length} fournisseurs rendus → ${sortie}`);
