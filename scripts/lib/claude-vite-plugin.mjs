/**
 * Routes Claude servies par le serveur de développement Vite (celui que lance
 * le raccourci PRISM) : aucun proxy à démarrer à part.
 *   POST /api/claude/analyse     analyse d'un dossier d'offres
 *   POST /api/claude/classement  classement des fichiers non reconnus
 *   POST /api/claude/exigences   pièces exigées d'après le texte du règlement de consultation
 *   GET  /api/claude/etat        la commande « claude » est-elle disponible ?
 * Passe par la session Claude Code du poste (`claude -p`), sans clé d'API.
 * Seuls des noms de fichiers sont transmis, sauf pour /exigences qui reçoit le texte du
 * règlement de consultation (document de l'acheteur, pas une offre).
 */
import { spawn } from 'node:child_process';
import { analyseWithClaude, classifyWithClaude, exigencesFromRc, verifierAvecClaude } from './claude-classify.mjs';

const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

function readJson(req, max = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > max) { reject(new Error('Requête trop volumineuse')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('JSON invalide')); } });
    req.on('error', reject);
  });
}

const claudeDisponible = () => new Promise(resolve => {
  const fin = v => resolve(v);
  try {
    const c = spawn('claude', ['--version'], { windowsHide: true });
    let out = '';
    c.stdout.on('data', d => { out += d; });
    c.on('error', () => fin(null));
    c.on('close', code => fin(code === 0 ? out.trim() : null));
  } catch { fin(null); }
});

export default function claudeRoutes() {
  return {
    name: 'prism-claude-routes',
    configureServer(server) {
      server.middlewares.use('/api/claude', async (req, res) => {
        const send = (code, body) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify(body)); };
        const origin = req.headers.origin || '';
        if (origin && !LOCAL.test(origin)) return send(403, { error: 'Origine non autorisée' });
        try {
          if (req.method === 'GET' && req.url.startsWith('/etat')) {
            const version = await claudeDisponible();
            return send(200, { disponible: !!version, version });
          }
          if (req.method !== 'POST') return send(405, { error: 'Méthode non autorisée' });
          const body = await readJson(req);
          if (req.url.startsWith('/analyse')) {
            const fournisseurs = (Array.isArray(body.fournisseurs) ? body.fournisseurs : [])
              .map(f => ({ nom: String(f.nom || ''), fichiers: (Array.isArray(f.fichiers) ? f.fichiers : []).map(String) }))
              .filter(f => f.nom);
            if (!fournisseurs.length) return send(400, { error: 'Aucun fournisseur à analyser' });
            return send(200, { resultats: await analyseWithClaude({ marche: String(body.marche || ''), pieces: (body.pieces || []).map(String), fournisseurs }) });
          }
          if (req.url.startsWith('/verification')) {
            const cas = (Array.isArray(body.cas) ? body.cas : [])
              .map(c => ({ fournisseur: String(c.fournisseur || ''), piece: String(c.piece || ''), fichiers: (Array.isArray(c.fichiers) ? c.fichiers : []).map(String).slice(0, 6) }))
              .filter(c => c.fournisseur && c.piece && c.fichiers.length).slice(0, 80);
            return send(200, { verifications: await verifierAvecClaude({ marche: String(body.marche || ''), cas }) });
          }
          if (req.url.startsWith('/exigences')) {
            const texte = String(body.texte || '');
            if (texte.trim().length < 200) return send(400, { error: 'Texte du règlement de consultation vide ou illisible (PDF scanné ?)' });
            return send(200, { exigences: await exigencesFromRc({ texte, pieces: (body.pieces || []).map(String) }) });
          }
          if (req.url.startsWith('/classement')) {
            const files = Array.isArray(body.files) ? body.files : [];
            if (!files.length) return send(400, { error: 'Aucun fichier à classer' });
            if (files.length > 3000) return send(400, { error: 'Trop de fichiers (3000 maximum)' });
            return send(200, { items: await classifyWithClaude({ marche: String(body.marche || ''), files: files.map(f => ({ id: f.id, fournisseur: String(f.fournisseur || ''), path: String(f.path || '') })) }) });
          }
          send(404, { error: 'Route inconnue' });
        } catch (e) {
          send(500, { error: e?.message || String(e) });
        }
      });
    },
  };
}
