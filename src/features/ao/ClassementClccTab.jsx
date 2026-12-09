/**
 * ClassementClccTab.jsx
 * Onglet « Classement CLCC » : reprend le processus achat actuel dans PRISM.
 *   1. Acheteur — les offres sont déposées et classées sur le serveur (dossier sélectionné en haut de page)
 *   2. Assistante de direction — reclassement des pièces et choix des titulaires
 *   3. Diffusion — copie vers le SharePoint « Marchés attribués » de chaque centre
 */
import React, { useState, useMemo, useEffect } from 'react';
import { getAllFiles, download } from '../../utils/analyseFolder';
import {
  FAMILLES, RUBRIQUES, groupFiles, listFournisseurs, buildPlan, executePlan,
  isClccFolder, compact, journalToCsv, resumeJournal, MODELES, MODELE_DEFAUT, estProtege,
} from '../../utils/classementClcc';

const PROXY = 'http://localhost:3001';
const SKIP_DIRS = /(^|\/)(standardis[eé]s|compilation|__pycache__)(\/|$)/i;

const STATUTS = {
  'a-diffuser':       { label: 'À diffuser',      bg: 'var(--green-soft)', color: 'var(--green-text)' },
  'non-titulaire':    { label: 'Non titulaire',   bg: 'var(--surface-subtle)', color: 'var(--text-3)' },
  'sans-fournisseur': { label: 'Sans fournisseur', bg: 'var(--amber-soft)', color: 'var(--amber-text)' },
  'hors-modele':      { label: 'Hors structure',  bg: 'var(--amber-soft)', color: 'var(--amber-text)' },
  'doublon':          { label: 'Doublon',         bg: 'var(--surface-subtle)', color: 'var(--text-3)' },
  'ignore':           { label: 'Non diffusé',     bg: 'var(--surface-subtle)', color: 'var(--text-3)' },
};

const browserAdapter = handles => ({
  listDirs: async dir => {
    const out = [];
    for await (const [name, h] of dir.entries()) if (h.kind === 'directory') out.push(name);
    return out;
  },
  getDir: (dir, name, create) => dir.getDirectoryHandle(name, { create }).catch(() => null),
  fileExists: (dir, name) => dir.getFileHandle(name).then(() => true, () => false),
  copy: async (path, dir, name) => {
    const file = await handles.get(path).getFile();
    const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
    await w.write(file);
    await w.close();
  },
});

function Etape({ n, titre, qui, children }) {
  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="card-body">
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 12 }}>
          <span style={{ width: 24, height: 24, borderRadius: 12, background: 'var(--orange)', color: '#fff', fontSize: 12, fontWeight: 700, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{n}</span>
          <span style={{ fontSize: 15, fontWeight: 700 }}>{titre}</span>
          <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{qui}</span>
        </div>
        {children}
      </div>
    </div>
  );
}

const Note = ({ tone = 'blue', children }) => (
  <div style={{ fontSize: 12.5, padding: '8px 12px', borderRadius: 8, background: `var(--${tone}-soft)`, color: `var(--${tone}-text)`, marginTop: 10 }}>{children}</div>
);

export default function ClassementClccTab({ dirHandle, marche }) {
  const storeKey = 'gm-classement-' + (marche?.id || 'x');
  const saved = useMemo(() => { try { return JSON.parse(localStorage.getItem(storeKey) || '{}'); } catch { return {}; } }, [storeKey]);

  const [items, setItems] = useState([]);
  const [handles, setHandles] = useState(new Map());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const [titulaires, setTitulaires] = useState(saved.titulaires || []);
  const [overrides, setOverrides] = useState(saved.overrides || {});
  const [filtre, setFiltre] = useState('a-relire');
  const [visible, setVisible] = useState(80);
  const [claudeEtat, setClaudeEtat] = useState('');

  const [famille, setFamille] = useState(saved.famille || FAMILLES.find(f => f.toLowerCase().replace('&', '').startsWith(String(marche?.secteur || '?').toLowerCase().replace(/[^a-z]/g, '').slice(0, 5))) || FAMILLES[0]);
  const [dossierMarche, setDossierMarche] = useState(saved.dossierMarche || [marche?.reference, marche?.nom].filter(Boolean).join('_'));
  const [modele, setModele] = useState(MODELES[saved.modele] ? saved.modele : MODELE_DEFAUT);
  const [lib, setLib] = useState(null);
  const [clccs, setClccs] = useState([]);
  const [choisis, setChoisis] = useState([]);
  const [creer, setCreer] = useState(true);
  const [ecraser, setEcraser] = useState(false);
  const [journal, setJournal] = useState(null);
  const [simule, setSimule] = useState(false);
  const [running, setRunning] = useState('');

  useEffect(() => {
    try { localStorage.setItem(storeKey, JSON.stringify({ titulaires, overrides, famille, dossierMarche, modele })); } catch { /* quota */ }
  }, [storeKey, titulaires, overrides, famille, dossierMarche, modele]);

  // ── Étape 1 : lecture du dossier classé par l'acheteur ──
  useEffect(() => {
    if (!dirHandle) { setItems([]); return; }
    let annule = false;
    (async () => {
      setLoading(true); setError('');
      try {
        const files = (await getAllFiles(dirHandle)).filter(f => !SKIP_DIRS.test(f.path) && !/^(desktop\.ini|thumbs\.db)$/i.test(f.name));
        if (annule) return;
        setHandles(new Map(files.map(f => [f.path, f.handle])));
        setItems(groupFiles(files.map(f => f.path)));
      } catch (e) { if (!annule) setError('Lecture du dossier impossible : ' + (e?.message || e)); }
      if (!annule) setLoading(false);
    })();
    return () => { annule = true; };
  }, [dirHandle]);

  const fournisseurs = useMemo(() => listFournisseurs(items), [items]);
  const plan = useMemo(() => buildPlan(items, { titulaires, overrides, modele }), [items, titulaires, overrides, modele]);
  const aDiffuser = plan.filter(l => l.statut === 'a-diffuser');
  const aRelire = plan.filter(l => l.confiance === 'defaut' && (l.statut === 'a-diffuser' || l.statut === 'sans-fournisseur'));
  const lignes = filtre === 'a-relire' ? aRelire : filtre === 'tous' ? plan : plan.filter(l => l.statut === filtre || l.rubrique === filtre);

  // Tout changement du plan invalide la simulation précédente
  useEffect(() => { setSimule(false); setJournal(null); }, [plan, famille, dossierMarche, choisis, creer, ecraser, lib, modele]);

  const toggleTitulaire = key => setTitulaires(t => t.includes(key) ? t.filter(k => k !== key) : [...t, key]);
  const setRubrique = (path, value) => {
    const [rubrique, sous] = value.split(':');
    setOverrides(o => ({ ...o, [path]: { rubrique, sous: sous || undefined, raison: 'corrigé à la main' } }));
  };

  // ── Lien claude -p (via le proxy local) ──
  async function affinerAvecClaude() {
    if (!aRelire.length) return;
    setClaudeEtat(`Claude classe ${aRelire.length} fichier(s)…`);
    try {
      const res = await fetch(PROXY + '/api/classement', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          marche: dossierMarche,
          files: aRelire.map((l, i) => ({ id: i, fournisseur: l.fournisseur, path: l.path })),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || res.statusText);
      const next = { ...overrides };
      for (const r of data.items || []) {
        const l = aRelire[r.id];
        if (l) next[l.path] = { rubrique: r.rubrique, sous: r.sous, ordre: r.ordre, raison: r.raison, source: 'claude' };
      }
      setOverrides(next);
      setClaudeEtat(`${(data.items || []).length} fichier(s) classé(s) par Claude — à relire avant diffusion.`);
    } catch (e) {
      setClaudeEtat(e instanceof TypeError
        ? 'Proxy local injoignable : lancez « npm run copilot » dans un terminal, puis réessayez.'
        : 'Échec : ' + e.message);
    }
  }

  // ── Étape 3 : bibliothèque SharePoint synchronisée ──
  async function choisirLib() {
    try {
      const h = await window.showDirectoryPicker({ mode: 'readwrite', id: 'gm-lib-clcc' });
      if (estProtege(h.name)) { setError('Le dossier « Centrale d\'achats » est en lecture seule : il ne peut pas servir de destination.'); return; }
      const names = [];
      for await (const [name, e] of h.entries()) if (e.kind === 'directory' && isClccFolder(name)) names.push(name);
      names.sort((a, b) => a.localeCompare(b));
      setLib(h); setClccs(names); setChoisis([]);
      setError(names.length ? '' : 'Aucun dossier de centre (« Ville - Nom du centre ») dans ce dossier : sélectionnez la racine de la bibliothèque « Marchés attribués ».');
    } catch (e) { if (e.name !== 'AbortError') setError(e.message); }
  }

  async function lancer(dryRun) {
    if (!dryRun) {
      const ok = window.confirm(
        `Copier ${aDiffuser.length} fichier(s) vers ${choisis.length} centre(s) dans « ${lib.name} » ?\n\n` +
        `Dossier : ${famille} / ${dossierMarche}\n` +
        (ecraser ? 'Les fichiers déjà présents seront REMPLACÉS.' : 'Les fichiers déjà présents ne seront pas modifiés.') +
        '\n\nOneDrive enverra ensuite les fichiers vers SharePoint : les centres y auront accès.');
      if (!ok) return;
    }
    setRunning(dryRun ? 'Simulation' : 'Copie'); setError('');
    try {
      const j = await executePlan({
        adapter: browserAdapter(handles), libRoot: lib, clccs: choisis, famille, marche: dossierMarche.trim(), plan, modele,
        dryRun, creer, ecraser, onProgress: c => setRunning((dryRun ? 'Simulation — ' : 'Copie — ') + c),
      });
      setJournal({ lignes: j, dryRun });
      setSimule(dryRun);
    } catch (e) { setError((dryRun ? 'Simulation' : 'Copie') + ' interrompue : ' + (e?.message || e)); }
    setRunning('');
  }

  if (!dirHandle) {
    return (
      <div className="card fade-in"><div className="card-body" style={{ color: 'var(--text-3)', fontSize: 14 }}>
        Sélectionnez d'abord, en haut de la page, le dossier des offres classé par l'acheteur sur le serveur.
      </div></div>
    );
  }

  const resume = journal ? resumeJournal(journal.lignes) : null;
  const problemes = journal ? journal.lignes.filter(j => /^(erreur|à router|ignoré)/.test(j.statut)) : [];
  const pret = lib && choisis.length > 0 && aDiffuser.length > 0 && dossierMarche.trim();
  const commande = `node scripts/classement-clcc.mjs --source "<dossier des offres>" --marche "${dossierMarche}" --famille "${famille}" --modele ${modele} --titulaires "${fournisseurs.filter(f => titulaires.includes(f.key)).map(f => f.nom).join(',')}" --claude --lib "<bibliothèque synchronisée>" --clcc all`;

  return (
    <div className="fade-in">
      {error && <Note tone="red">{error}</Note>}

      <Etape n={1} titre="Dossier des offres" qui="Acheteur — dépôt et classement sur le serveur">
        {loading ? <div style={{ fontSize: 13, color: 'var(--text-3)' }}>Lecture du dossier…</div> : (
          <div style={{ fontSize: 13 }}>
            <strong>{dirHandle.name}</strong> — {items.length} fichier(s), {fournisseurs.length} dossier(s) fournisseur.
            {!fournisseurs.length && items.length > 0 && <Note tone="amber">Aucun sous-dossier fournisseur détecté. Organisation attendue : un dossier par fournisseur, éventuellement rangé par lot (« Lot 1 / Fournisseur / fichiers »).</Note>}
          </div>
        )}
      </Etape>

      <Etape n={2} titre="Reclassement" qui="Assistante de direction — titulaires et rubrique de chaque pièce">
        <div style={{ fontSize: 12.5, color: 'var(--text-2)', marginBottom: 8 }}>
          Cochez les fournisseurs <strong>titulaires</strong> : seules leurs pièces sont transmises aux centres.
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 14 }}>
          {fournisseurs.map(f => {
            const on = titulaires.includes(f.key);
            return (
              <label key={f.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 10px', borderRadius: 8, fontSize: 13, cursor: 'pointer', border: '1px solid ' + (on ? 'var(--orange)' : 'var(--border-strong)'), background: on ? 'var(--orange-soft)' : 'var(--surface)' }}>
                <input type="checkbox" checked={on} onChange={() => toggleTitulaire(f.key)} />
                {f.nom}
                <span style={{ fontSize: 11, color: 'var(--text-3)' }}>{f.nb} fich.{f.lots.length ? ' · lot ' + f.lots.join(', ') : ''}</span>
              </label>
            );
          })}
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', marginBottom: 10 }}>
          <select value={filtre} onChange={e => { setFiltre(e.target.value); setVisible(80); }} style={{ padding: '6px 8px', borderRadius: 6, border: '1px solid var(--border-strong)', fontSize: 13 }}>
            <option value="a-relire">À relire — non reconnus ({aRelire.length})</option>
            <option value="a-diffuser">À diffuser ({aDiffuser.length})</option>
            {RUBRIQUES.filter(r => r.id !== 'ignore').map(r => <option key={r.id} value={r.id}>{r.label} ({plan.filter(l => l.rubrique === r.id).length})</option>)}
            <option value="sans-fournisseur">Sans fournisseur ({plan.filter(l => l.statut === 'sans-fournisseur').length})</option>
            <option value="hors-modele">Hors structure ({plan.filter(l => l.statut === 'hors-modele').length})</option>
            <option value="tous">Tous les fichiers ({plan.length})</option>
          </select>
          <button className="btn btn-outline" onClick={affinerAvecClaude} disabled={!aRelire.length || claudeEtat.endsWith('…')}>
            Faire classer les non reconnus par Claude
          </button>
          <button className="btn" onClick={() => download(JSON.stringify({ marche: dossierMarche, famille, modele, plan: plan.map(({ dossiers, ...l }) => l) }, null, 2), `plan_classement_${marche?.reference || 'marche'}.json`, 'application/json')} disabled={!plan.length}>
            Exporter le plan
          </button>
          {Object.keys(overrides).length > 0 && (
            <button className="btn btn-sm" onClick={() => { if (window.confirm('Annuler toutes les corrections (manuelles et Claude) ?')) setOverrides({}); }}>Réinitialiser les corrections</button>
          )}
        </div>
        {claudeEtat && <Note tone={/Échec|injoignable/.test(claudeEtat) ? 'red' : 'blue'}>{claudeEtat}</Note>}
        <div style={{ fontSize: 11.5, color: 'var(--text-3)', margin: '8px 0' }}>
          Claude ne reçoit que les noms de fichiers et de dossiers, jamais le contenu des offres.
        </div>

        {lignes.length === 0 ? (
          <div style={{ fontSize: 13, color: 'var(--text-3)', padding: '12px 0' }}>
            {filtre === 'a-relire' ? 'Aucun fichier à relire : tout a été reconnu.' : 'Aucun fichier dans cette vue.'}
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="table" style={{ fontSize: 12.5 }}>
              <thead><tr><th>Fournisseur</th><th>Fichier</th><th>Rubrique</th><th>Destination dans le dossier du marché</th><th>État</th></tr></thead>
              <tbody>
                {lignes.slice(0, visible).map(l => {
                  const st = STATUTS[l.statut] || STATUTS.ignore;
                  return (
                    <tr key={l.path}>
                      <td style={{ whiteSpace: 'nowrap' }}>{l.fournisseur || '—'}{l.lot != null ? ` · lot ${l.lot}` : ''}</td>
                      <td title={l.path} style={{ maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{l.name}</td>
                      <td>
                        <select value={l.rubrique === 'pieces' ? 'pieces:' + (l.sous || 'Technique') : l.rubrique} onChange={e => setRubrique(l.path, e.target.value)} style={{ fontSize: 12, padding: '3px 4px', borderRadius: 5, border: '1px solid var(--border-strong)', maxWidth: 210 }}>
                          {RUBRIQUES.filter(r => r.id !== 'pieces').map(r => <option key={r.id} value={r.id}>{r.label}</option>)}
                          {['Administratif', 'Financier', 'Technique'].map(s => <option key={s} value={'pieces:' + s}>Pièces de marché — {s}</option>)}
                        </select>
                        <div style={{ fontSize: 10.5, color: l.confiance === 'defaut' ? 'var(--amber)' : 'var(--text-3)' }}>{l.confiance === 'claude' ? 'Claude : ' : ''}{l.raison}</div>
                      </td>
                      <td style={{ fontFamily: 'monospace', fontSize: 11.5, color: 'var(--text-2)' }}>{l.dest ? l.dest.join(' / ') : '—'}</td>
                      <td><span style={{ padding: '2px 8px', borderRadius: 10, fontSize: 11, fontWeight: 600, background: st.bg, color: st.color, whiteSpace: 'nowrap' }}>{st.label}</span></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {lignes.length > visible && (
              <button className="btn btn-sm" style={{ marginTop: 8 }} onClick={() => setVisible(v => v + 200)}>Afficher la suite ({lignes.length - visible} restants)</button>
            )}
          </div>
        )}
      </Etape>

      <Etape n={3} titre="Diffusion aux centres" qui="Copie vers le SharePoint « Marchés attribués »">
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 12, marginBottom: 12 }}>
          <label style={{ fontSize: 12, color: 'var(--text-2)', gridColumn: '1 / -1' }}>Structure du dossier de marché
            <select value={modele} onChange={e => setModele(e.target.value)} style={{ display: 'block', width: '100%', marginTop: 4, padding: '7px 8px', borderRadius: 6, border: '1px solid var(--border-strong)', fontSize: 13 }}>
              {Object.entries(MODELES).map(([k, m]) => <option key={k} value={k}>{m.label}</option>)}
            </select>
          </label>
          <label style={{ fontSize: 12, color: 'var(--text-2)' }}>Famille
            <select value={famille} onChange={e => setFamille(e.target.value)} style={{ display: 'block', width: '100%', marginTop: 4, padding: '7px 8px', borderRadius: 6, border: '1px solid var(--border-strong)', fontSize: 13 }}>
              {FAMILLES.map(f => <option key={f}>{f}</option>)}
            </select>
          </label>
          <label style={{ fontSize: 12, color: 'var(--text-2)' }}>Dossier du marché (code en tête, ex. PPE033_Radiothérapie)
            <input value={dossierMarche} onChange={e => setDossierMarche(e.target.value.replace(/[\\/:*?"<>|]/g, ''))} style={{ display: 'block', width: '100%', marginTop: 4, padding: '7px 8px', borderRadius: 6, border: '1px solid var(--border-strong)', fontSize: 13 }} />
          </label>
        </div>

        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <button className="btn btn-outline" onClick={choisirLib}>{lib ? 'Changer de bibliothèque' : 'Choisir la bibliothèque SharePoint synchronisée'}</button>
          {lib && <span style={{ fontSize: 13 }}><strong>{lib.name}</strong> — {clccs.length} centre(s)</span>}
        </div>
        {!lib && <Note>Sélectionnez le dossier OneDrive de la bibliothèque (ex. « Marchés Unicancer - Marchés attribués »). Pour un essai, utilisez d'abord « Marchés Unicancer - test ».</Note>}

        {lib && clccs.length > 0 && (
          <>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '14px 0 8px' }}>
              <span style={{ fontSize: 12.5, color: 'var(--text-2)' }}>Centres ayant donné mandat : {choisis.length} / {clccs.length}</span>
              <button className="btn btn-sm" onClick={() => setChoisis(clccs)}>Tous</button>
              <button className="btn btn-sm" onClick={() => setChoisis([])}>Aucun</button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 4, marginBottom: 12 }}>
              {clccs.map(c => (
                <label key={c} style={{ fontSize: 12.5, display: 'flex', gap: 6, alignItems: 'center', cursor: 'pointer' }}>
                  <input type="checkbox" checked={choisis.includes(c)} onChange={() => setChoisis(s => s.includes(c) ? s.filter(x => x !== c) : [...s, c])} />{c}
                </label>
              ))}
            </div>
            <label style={{ fontSize: 12.5, display: 'flex', gap: 6, alignItems: 'center' }}>
              <input type="checkbox" checked={creer} onChange={e => setCreer(e.target.checked)} />Créer les dossiers absents chez un centre
            </label>
            <label style={{ fontSize: 12.5, display: 'flex', gap: 6, alignItems: 'center', marginTop: 4 }}>
              <input type="checkbox" checked={ecraser} onChange={e => setEcraser(e.target.checked)} />Remplacer les fichiers déjà présents (SharePoint garde l'historique des versions)
            </label>

            <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginTop: 14, flexWrap: 'wrap' }}>
              <button className="btn btn-primary" onClick={() => lancer(true)} disabled={!pret || !!running}>1. Simuler</button>
              <button className="btn btn-success" onClick={() => lancer(false)} disabled={!pret || !simule || !!running}>2. Copier vers les centres</button>
              <span style={{ fontSize: 12.5, color: 'var(--text-3)' }}>
                {running || (!aDiffuser.length ? 'Aucun fichier à diffuser : cochez les titulaires à l\'étape 2.' : !choisis.length ? 'Cochez au moins un centre.' : !simule ? 'La copie se débloque après une simulation.' : '')}
              </span>
            </div>
          </>
        )}

        {journal && (
          <div style={{ marginTop: 14 }}>
            <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 6 }}>{journal.dryRun ? 'Résultat de la simulation (rien n\'a été copié)' : 'Copie terminée'}</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {Object.entries(resume).map(([k, n]) => (
                <span key={k} style={{ fontSize: 12.5, padding: '4px 10px', borderRadius: 8, background: /^(erreur|à router)/.test(k) ? 'var(--red-soft)' : /^ignoré|déjà/.test(k) ? 'var(--amber-soft)' : 'var(--green-soft)' }}><strong>{n}</strong> {k}</span>
              ))}
              <button className="btn btn-sm" onClick={() => download(journalToCsv(journal.lignes), `journal_classement_${marche?.reference || 'marche'}_${journal.dryRun ? 'simulation' : 'copie'}.csv`, 'text/csv')}>Télécharger le journal</button>
            </div>
            {problemes.slice(0, 8).map((j, i) => (
              <div key={i} style={{ fontSize: 12, color: 'var(--red-text)', marginTop: 4 }}>{j.clcc} — {j.destination} — {j.statut}</div>
            ))}
            {problemes.length > 8 && <div style={{ fontSize: 12, color: 'var(--text-3)', marginTop: 4 }}>… et {problemes.length - 8} autre(s), voir le journal.</div>}
            {!journal.dryRun && <Note tone="green">OneDrive envoie maintenant les fichiers vers SharePoint (icône nuage dans la barre des tâches).</Note>}
          </div>
        )}

        <details style={{ marginTop: 16, fontSize: 12.5, color: 'var(--text-2)' }}>
          <summary style={{ cursor: 'pointer' }}>Faire le même classement en ligne de commande (Claude Code)</summary>
          <pre style={{ whiteSpace: 'pre-wrap', background: 'var(--surface-subtle)', padding: 10, borderRadius: 8, fontSize: 11.5, marginTop: 8 }}>{commande}</pre>
          Simulation par défaut ; ajoutez <code>--apply</code> pour copier. L'option <code>--claude</code> appelle <code>claude -p</code> pour les fichiers non reconnus.
        </details>
      </Etape>
    </div>
  );
}
