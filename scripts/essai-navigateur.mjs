#!/usr/bin/env node
/**
 * Essai de bout en bout dans un vrai navigateur (Edge sans fenêtre, piloté par le protocole DevTools).
 *
 *   node scripts/essai-navigateur.mjs "<dossier d'offres>" "<dossier de sortie>" [--marche <id>] [--url http://localhost:5173]
 *
 * Le dossier d'offres est recopié dans le stockage privé du navigateur (OPFS, profil jetable) et servi
 * à PRISM à la place du sélecteur de dossier. À n'utiliser qu'avec un dossier FICTIF : l'analyse Claude
 * automatique se déclenche comme pour un acheteur. Produit des captures d'écran et un compte rendu.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const [dossier, sortie] = argv.filter((a, i) => !a.startsWith('--') && !(argv[i - 1] || '').startsWith('--'));
if (!dossier || !sortie) { console.error('Usage : node scripts/essai-navigateur.mjs "<dossier d\'offres fictif>" "<dossier de sortie>"'); process.exit(1); }
const base = opt('url', 'http://localhost:5173');
const marche = opt('marche', 'inv-accelerateurs');
const port = 9333;
await fs.mkdir(sortie, { recursive: true });

const edge = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(existsSync);
if (!edge) { console.error('Edge ou Chrome introuvable.'); process.exit(1); }
const profil = path.join(sortie, 'profil-navigateur');
await fs.rm(profil, { recursive: true, force: true });
const nav = spawn(edge, ['--headless=new', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${profil}`, '--window-size=1366,1000', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
const pause = ms => new Promise(r => setTimeout(r, ms));

let page;
for (let i = 0; i < 40 && !page; i++) { await pause(500); try { page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page'); } catch { /* pas encore prêt */ } }
if (!page) { nav.kill(); console.error('Navigateur injoignable.'); process.exit(1); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((ok, ko) => { ws.onopen = ok; ws.onerror = ko; });
let seq = 0; const attente = new Map(); const erreurs = [];
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && attente.has(m.id)) { const { ok, ko } = attente.get(m.id); attente.delete(m.id); m.error ? ko(new Error(m.error.message)) : ok(m.result); }
  else if (m.method === 'Runtime.exceptionThrown') erreurs.push('exception : ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).split('\n')[0]);
  else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') erreurs.push('console.error : ' + m.params.args.map(a => a.value ?? a.description ?? '').join(' ').slice(0, 220));
};
const cdp = (method, params = {}) => new Promise((ok, ko) => { const id = ++seq; attente.set(id, { ok, ko }); ws.send(JSON.stringify({ id, method, params })); });
const js = async (expr) => {
  const r = await cdp('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
let nCap = 0;
const capture = async nom => { const { data } = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }); const f = path.join(sortie, `${String(++nCap).padStart(2, '0')}-${nom}.png`); await fs.writeFile(f, Buffer.from(data, 'base64')); return f; };
const texte = () => js(`return document.body.innerText;`);
const cliquer = (libelle, sel = 'button, .tab, a') => js(`const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find(x => x.innerText && x.innerText.trim().replace(/\\s+/g, ' ').includes(${JSON.stringify(libelle)}) && !x.disabled); if (!e) return false; e.scrollIntoView({ block: 'center' }); e.click(); return true;`);
const attendre = async (cond, sec, quoi) => { for (let i = 0; i < sec * 2; i++) { if (await js(`return !!(${cond});`)) return true; await pause(500); } rapport.push(`  ✗ délai dépassé (${sec} s) : ${quoi}`); return false; };
const rapport = [];
const etape = (ok, quoi) => { rapport.push(`${ok ? '✓' : '✗'} ${quoi}`); console.log(`${ok ? '✓' : '✗'} ${quoi}`); return ok; };

try {
  await cdp('Page.enable'); await cdp('Runtime.enable');
  await cdp('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: path.resolve(sortie), eventsEnabled: false }).catch(() => {});
  await cdp('Page.navigate', { url: `${base}/#/marche/${marche}/analyse` });
  await pause(2500);
  await js(`document.querySelector('[class*=splash], body > div > div')?.click?.(); return 1;`).catch(() => {});
  etape(await attendre(`document.body.innerText.includes('Sélectionner le dossier')`, 25, 'page d\'analyse affichée'), 'La page d\'analyse s\'affiche après l\'écran d\'accueil');
  await capture('page-analyse-vide');

  // Recopie du dossier fictif dans le stockage privé du navigateur
  const fichiers = [];
  const parcourir = async (d, rel = '') => { for (const e of await fs.readdir(d, { withFileTypes: true })) { const r = rel ? rel + '/' + e.name : e.name; if (e.isDirectory()) await parcourir(path.join(d, e.name), r); else fichiers.push(r); } };
  await parcourir(dossier);
  const nomDossier = path.basename(dossier);
  await js(`const racine = await navigator.storage.getDirectory(); try { await racine.removeEntry(${JSON.stringify(nomDossier)}, { recursive: true }); } catch {} window.__dossier = await racine.getDirectoryHandle(${JSON.stringify(nomDossier)}, { create: true }); return 1;`);
  for (const rel of fichiers) {
    const b64 = (await fs.readFile(path.join(dossier, rel))).toString('base64');
    await js(`const segs = ${JSON.stringify(rel)}.split('/'); let d = window.__dossier; for (const s of segs.slice(0, -1)) d = await d.getDirectoryHandle(s, { create: true });
      const h = await d.getFileHandle(segs.at(-1), { create: true }); const w = await h.createWritable();
      const bin = atob(${JSON.stringify(b64)}); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
      await w.write(u); await w.close(); return 1;`);
  }
  etape(true, `${fichiers.length} fichiers du dossier fictif copiés dans le navigateur`);
  await js(`window.showDirectoryPicker = async () => window.__dossier; return 1;`);

  // Étape 1 : sélection du dossier et analyse
  etape(await cliquer('Sélectionner le dossier'), 'Clic sur « Sélectionner le dossier »');
  const scan = await attendre(`document.body.innerText.includes('Complétude par fournisseur')`, 120, 'tableau de bord après analyse');
  etape(scan, 'Le dossier est analysé et le tableau de bord s\'affiche');
  await pause(1500); await capture('tableau-de-bord');
  let t = await texte();
  etape(/FOURNISSEURS\s*4/i.test(t.replace(/\n/g, ' ')), 'Quatre fournisseurs détectés');
  const large = await js(`return { page: document.documentElement.scrollWidth, fenetre: window.innerWidth };`);
  etape(large.page <= large.fenetre + 2, `Pas de débordement horizontal (page ${large.page} px, fenêtre ${large.fenetre} px)`);

  // Filtrage croisé
  etape(await cliquer('Non fournies', 'button'), 'Clic sur « Non fournies » dans le graphique d\'état');
  await pause(400);
  etape((await texte()).includes('État : Non fournie'), 'Le filtre « État : Non fournie » est actif');
  await capture('filtre-non-fournies');
  await cliquer('Tout afficher', 'button');
  etape(await cliquer('Contacts (', 'button'), 'Ouverture du volet Contacts');
  await pause(400); await capture('contacts');
  etape(await cliquer('Checklist par fournisseur', 'button'), 'Ouverture de la checklist par fournisseur');
  await pause(500); await capture('checklist');
  etape((await texte()).includes('Demande de compléments') || (await texte()).includes('Toutes les pièces obligatoires'), 'La checklist affiche le détail d\'un fournisseur');

  // Contrôle par Claude (automatique)
  const claudeFini = await attendre(`/Analyse du \\d/.test(document.body.innerText) || document.body.innerText.includes('Échec :') || document.body.innerText.includes("n'est pas joignable")`, 420, 'fin du contrôle par Claude');
  t = await texte();
  etape(claudeFini && /Analyse du \d/.test(t), 'Le contrôle par Claude se termine' + (t.includes('Échec :') ? ' — ÉCHEC : ' + (t.match(/Échec : [^\n]+/) || [''])[0] : ''));
  await capture('apres-claude');

  // Étape 2 : comparer les offres
  etape(await cliquer('Comparer les offres', 'button'), 'Passage à l\'étape « Comparer les offres »');
  etape(await attendre(`document.body.innerText.includes('Lu automatiquement')`, 180, 'lecture automatique terminée'), 'Prix et questionnaires lus automatiquement');
  await pause(800); await capture('comparer-prix');
  t = await texte();
  rapport.push('  bandeau : ' + (t.match(/Lu automatiquement[^\n]*(\n[^\n]*){0,4}/) || [''])[0].replace(/\n+/g, ' | ').slice(0, 220));
  for (const [onglet, attendu] of [['Questionnaire technique', 'fournisseur(s) positionné'], ['Questionnaire RSE', 'fournisseur'], ['Chiffrage', 'hiffrage']]) {
    const ok = await cliquer(onglet, '.tab'); await pause(600);
    etape(ok && (await texte()).includes(attendu), `Onglet « ${onglet} » affiché`);
  }
  await capture('comparer-questionnaire');

  // Exports
  for (const b of ['Prix compilés', 'Questionnaire technique', 'Pièces reçues et contacts']) await cliquer(b, 'button.btn-sm');
  await pause(3000);
  const telecharges = (await fs.readdir(sortie)).filter(f => /\.xlsx$/i.test(f));
  etape(telecharges.length >= 3, `Exports Excel téléchargés : ${telecharges.length} (${telecharges.join(' ; ')})`);

  // Notation
  etape(await cliquer('Commencer la notation', 'button'), 'Clic sur « Commencer la notation »');
  await pause(2500);
  const url = await js(`return location.hash;`);
  t = await texte();
  etape(url.endsWith('/notation') && !/Aucun(e)? (fichier|question|session)/i.test(t.slice(0, 1500)), `La notation s'ouvre avec les questionnaires (${url})`);
  await capture('notation');

  // Étape 3 : diffusion (affichage seulement, aucune copie)
  await cdp('Page.navigate', { url: `${base}/#/marche/${marche}/analyse` }); await pause(6500);
  await js(`document.querySelector('body > div > div')?.click?.(); return 1;`).catch(() => {});
  await attendre(`document.body.innerText.includes('Diffuser aux centres')`, 20, 'retour à la page d\'analyse');
  etape(await cliquer('Diffuser aux centres', 'button'), 'Passage à l\'étape « Diffuser aux centres » (affichage, sans copie)');
  await pause(800); await capture('diffuser');
} catch (e) {
  etape(false, 'Erreur du script : ' + e.message);
  await capture('erreur').catch(() => {});
} finally {
  const uniques = [...new Set(erreurs)];
  rapport.push('', `Erreurs JavaScript relevées : ${uniques.length}`, ...uniques.slice(0, 15).map(e => '  - ' + e));
  await fs.writeFile(path.join(sortie, 'compte-rendu.txt'), rapport.join('\n'));
  console.log(`\nErreurs JavaScript relevées : ${uniques.length}`); uniques.slice(0, 15).forEach(e => console.log('  - ' + e));
  ws.close(); nav.kill();
}
