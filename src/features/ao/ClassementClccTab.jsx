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
  releverPositionnement, etatCentre, clccForFile,
} from '../../utils/classementClcc';
import * as XLSX from 'xlsx';
import { saveFolderHandle, getFolderHandle } from '../../utils/folderStore';

const CLE_LIB = '__bibliotheque_clcc__'; // bibliothèque SharePoint mémorisée d'une session à l'autre

// État d'un centre sur un marché, tel que lu dans la bibliothèque SharePoint
const ETATS_CENTRE = {
  mandat:  { signe: '✓', label: 'Mandat déposé',           bg: '#ecfdf5', color: '#047857', bord: '#10b981' },
  dossier: { signe: '•', label: 'Dossier sans mandat',     bg: '#eff6ff', color: '#1d4ed8', bord: '#60a5fa' },
  vide:    { signe: '○', label: 'Dossier vide',            bg: '#f3f4f6', color: '#6b7280', bord: '#d1d5db' },
  absent:  { signe: '–', label: 'Pas de dossier',          bg: '#fff',    color: '#9ca3af', bord: '#e5e7eb' },
};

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
  listEntries: async dir => {
    const out = [];
    for await (const [name, h] of dir.entries()) out.push({ name, kind: h.kind, handle: h });
    return out;
  },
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

function Etape({ n, titre, qui, fait = false, resume = '', bloque = false, children }) {
  // Ligne de checklist : pastille verte une fois l'étape faite, résumé d'une ligne, détail repliable
  // Repliée seulement si l'étape était déjà faite à l'ouverture de l'écran : elle ne se referme jamais
  // toute seule pendant qu'on y travaille. Un clic sur l'en-tête la replie ou la rouvre.
  const [ouvert, setOuvert] = useState(() => !fait);
  const visible = ouvert;
  return (
    <div className="card" style={{ marginBottom: 10, borderLeft: '4px solid ' + (fait ? '#10b981' : bloque ? 'var(--border-strong)' : 'var(--orange)'), opacity: bloque ? 0.65 : 1 }}>
      <button onClick={() => setOuvert(!visible)} style={{ display: 'flex', width: '100%', alignItems: 'center', gap: 12, padding: '12px 16px', border: 'none', background: 'none', cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left' }}>
        <span style={{ width: 28, height: 28, borderRadius: 14, flexShrink: 0, background: fait ? '#10b981' : bloque ? '#e5e7eb' : 'var(--orange)', color: fait || !bloque ? '#fff' : '#6b7280', fontSize: 13, fontWeight: 700, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>{fait ? '✓' : n}</span>
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: 'block', fontSize: 15, fontWeight: 700, color: 'var(--text)' }}>{titre}</span>
          <span style={{ display: 'block', fontSize: 12.5, color: fait ? '#047857' : 'var(--text-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{resume || qui}</span>
        </span>
        <span style={{ fontSize: 12, color: 'var(--text-3)', flexShrink: 0 }}>{visible ? 'Replier ▲' : 'Ouvrir ▼'}</span>
      </button>
      {visible && <div className="card-body" style={{ borderTop: '1px solid var(--border)' }}>{children}</div>}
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
  const [detail, setDetail] = useState(false);          // détail des fichiers de l'étape « Rangement »
  // Positionnement des centres, lu dans la bibliothèque : pour ce marché, puis pour tous les marchés à la demande
  const [position, setPosition] = useState(null);     // { parCentre, libelle } | null
  const [positionEtat, setPositionEtat] = useState('');
  const [matrice, setMatrice] = useState(null);
  const [matriceEtat, setMatriceEtat] = useState('');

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
      const res = await fetch('/api/claude/classement', {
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
      setClaudeEtat('Échec : ' + (e instanceof TypeError ? 'serveur PRISM injoignable, relancez PRISM par le raccourci.' : e.message));
    }
  }

  // ── Étape 3 : bibliothèque SharePoint synchronisée ──
  // Centres dont un mandat figure dans le dossier de l'acheteur (nom du fichier citant la ville)
  const mandatsSource = useMemo(() => new Set(plan.filter(l => l.rubrique === 'mandat').map(l => clccForFile(l.name, clccs)).filter(Boolean)), [plan, clccs]);

  // Pour le marché en cours : qui a déjà un dossier, qui a un mandat. Les centres positionnés sont précochés.
  useEffect(() => {
    if (!lib || !clccs.length || !dossierMarche.trim()) { setPosition(null); return; }
    let annule = false;
    const t = setTimeout(async () => {
      setPositionEtat('Lecture de la bibliothèque…');
      try {
        const { marches } = await releverPositionnement({ adapter: browserAdapter(handles), libRoot: lib, clccs, marche: dossierMarche.trim(), onProgress: m => !annule && setPositionEtat('Lecture de la bibliothèque… ' + m) });
        if (annule) return;
        const fiche = marches.find(m => m.famille.toLowerCase() === famille.toLowerCase()) || marches[0] || null;
        setPosition(fiche);
        const positionnes = clccs.filter(c => etatCentre(fiche?.parCentre[c]) === 'mandat' || mandatsSource.has(c));
        if (positionnes.length) setChoisis(positionnes);
        setPositionEtat('');
      } catch (e) { if (!annule) setPositionEtat('Lecture impossible : ' + (e?.message || e)); }
    }, 500);
    return () => { annule = true; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lib, clccs, dossierMarche, famille, mandatsSource]);

  async function releverTout() {
    if (!lib) return;
    setMatriceEtat('Lecture de tous les marchés…');
    try {
      const r = await releverPositionnement({ adapter: browserAdapter(handles), libRoot: lib, clccs, onProgress: m => setMatriceEtat('Lecture de tous les marchés… ' + m) });
      setMatrice(r.marches); setMatriceEtat('');
    } catch (e) { setMatriceEtat('Lecture impossible : ' + (e?.message || e)); }
  }
  function exporterMatrice() {
    const villes = clccs.map(c => c.split(' - ')[0]);
    const aoa = [['Famille', 'Marché', 'Centres avec mandat', 'Centres avec dossier', ...villes]];
    for (const m of matrice) {
      const etats = clccs.map(c => etatCentre(m.parCentre[c]));
      aoa.push([m.famille, m.libelle, etats.filter(e => e === 'mandat').length, etats.filter(e => e !== 'absent').length, ...etats.map(e => ({ mandat: 'Mandat', dossier: 'Dossier', vide: 'Vide', absent: '' }[e]))]);
    }
    const ws = XLSX.utils.aoa_to_sheet(aoa); ws['!cols'] = [{ wch: 16 }, { wch: 52 }, { wch: 12 }, { wch: 12 }, ...villes.map(() => ({ wch: 11 }))];
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Centres par marché');
    XLSX.writeFile(wb, 'Centres positionnés par marché.xlsx');
  }

  // Bibliothèque SharePoint (dossier synchronisé par OneDrive) : mémorisée, puis reconnectée d'un clic
  const [libMemo, setLibMemo] = useState(null);
  async function connecterLib(h) {
    if (estProtege(h.name)) { setError('Le dossier « Centrale d\'achats » est en lecture seule : il ne peut pas servir de destination.'); return; }
    const names = [];
    for await (const [name, e] of h.entries()) if (e.kind === 'directory' && isClccFolder(name)) names.push(name);
    names.sort((a, b) => a.localeCompare(b));
    setLib(h); setClccs(names); setChoisis([]); setMatrice(null); setPosition(null); setLibMemo(null);
    setError(names.length ? '' : 'Aucun dossier de centre (« Ville - Nom du centre ») dans ce dossier : sélectionnez la racine de la bibliothèque « Marchés attribués ».');
    if (names.length) saveFolderHandle(CLE_LIB, h).catch(() => {});
  }
  useEffect(() => {
    let annule = false;
    getFolderHandle(CLE_LIB).then(async h => {
      if (!h || annule) return;
      // Déjà autorisée dans cette session du navigateur : reconnexion directe ; sinon un clic suffit
      const perm = await h.queryPermission({ mode: 'readwrite' }).catch(() => 'denied');
      if (annule) return;
      if (perm === 'granted') connecterLib(h); else setLibMemo(h);
    }).catch(() => {});
    return () => { annule = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  async function reconnecterLib() {
    try { if (await libMemo.requestPermission({ mode: 'readwrite' }) === 'granted') await connecterLib(libMemo); }
    catch (e) { setError(e.message); }
  }
  async function choisirLib() {
    try { await connecterLib(await window.showDirectoryPicker({ mode: 'readwrite', id: 'gm-lib-clcc' })); }
    catch (e) { if (e.name !== 'AbortError') setError(e.message); }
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
      <div className="card" style={{ marginBottom: 14 }}><div className="card-body" style={{ fontSize: 13, color: 'var(--text-2)' }}>
        <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--text)', marginBottom: 6 }}>À quoi sert cette étape ?</div>
        Elle intervient <strong>une fois le marché attribué</strong>. Elle remplace le travail de reclassement fait à la main avant publication :
        prendre le dossier de l'acheteur, ne garder que les pièces des titulaires, et les copier dans le dossier SharePoint de chaque centre.
        <ol style={{ margin: '8px 0 0 18px', padding: 0, lineHeight: 1.7 }}>
          <li><strong>Dossier de l'acheteur</strong> : celui sélectionné en haut de la page. Il n'est jamais modifié.</li>
          <li><strong>Reclassement</strong> : cochez les fournisseurs retenus (titulaires). Chaque pièce est rangée sous Offre, Notification ou Avenants.</li>
          <li><strong>Publication</strong> : choisissez la bibliothèque SharePoint et les centres. Une simulation montre ce qui sera copié avant toute copie réelle.</li>
        </ol>
        <div style={{ marginTop: 8, color: 'var(--text-3)' }}>Tant que le marché n'est pas attribué, cette étape peut être ignorée.</div>
      </div></div>

      <Etape n={1} titre="Dossier de l'acheteur" qui="Le dossier sélectionné en haut de la page — il n'est jamais modifié" fait={items.length > 0}
        resume={items.length ? `${dirHandle.name} — ${items.length} fichier(s), ${fournisseurs.length} fournisseur(s)` : ''}>
        {loading ? <div style={{ fontSize: 13, color: 'var(--text-3)' }}>Lecture du dossier…</div> : (
          <div style={{ fontSize: 13 }}>
            <strong>{dirHandle.name}</strong> — {items.length} fichier(s), {fournisseurs.length} dossier(s) fournisseur.
            {!fournisseurs.length && items.length > 0 && <Note tone="amber">Aucun sous-dossier fournisseur détecté. Organisation attendue : un dossier par fournisseur, éventuellement rangé par lot (« Lot 1 / Fournisseur / fichiers »).</Note>}
          </div>
        )}
      </Etape>

      <Etape n={2} titre="Titulaires du marché" qui="Cochez les fournisseurs retenus : seules leurs pièces sont publiées" fait={titulaires.length > 0} bloque={!items.length}
        resume={titulaires.length ? `${titulaires.length} titulaire(s) : ${fournisseurs.filter(f => titulaires.includes(f.key)).map(f => f.nom).join(', ')}` : ''}>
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

      </Etape>

      <Etape n={3} titre="Rangement des pièces" qui="Chaque pièce des titulaires est rangée dans une rubrique du SharePoint" bloque={!titulaires.length}
        fait={aDiffuser.length > 0 && aRelire.length === 0}
        resume={aDiffuser.length ? `${aDiffuser.length} fichier(s) à publier${aRelire.length ? ` — ${aRelire.length} à relire` : ' — tout est reconnu'}` : ''}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10, marginBottom: 12 }}>
          {[...RUBRIQUES.filter(r => r.id !== 'ignore').map(r => ({ id: r.id, label: r.label.split(' — ')[0], n: aDiffuser.filter(l => l.rubrique === r.id).length, ton: '#10b981' })),
            { id: 'a-relire', label: 'À relire', n: aRelire.length, ton: '#f59e0b' }].filter(t => t.n > 0 || t.id === 'a-relire').map(t => (
            <button key={t.id} onClick={() => { setFiltre(t.id); setVisible(80); setDetail(true); }} style={{ textAlign: 'left', fontFamily: 'inherit', cursor: 'pointer', padding: '10px 12px', borderRadius: 10, background: '#fff', border: '1px solid ' + (filtre === t.id && detail ? 'var(--orange)' : 'var(--border-strong)'), borderLeft: `4px solid ${t.n ? t.ton : '#d1d5db'}` }}>
              <div style={{ fontSize: 22, fontWeight: 700, color: 'var(--text)' }}>{t.n}</div>
              <div style={{ fontSize: 12, color: 'var(--text-2)' }}>{t.label}</div>
            </button>
          ))}
        </div>
        <button className="btn btn-sm" onClick={() => setDetail(d => !d)} style={{ marginBottom: 10 }}>{detail ? 'Masquer le détail des fichiers' : 'Voir et corriger le détail des fichiers'}</button>
        {detail && (<>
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
        {claudeEtat && <Note tone={/Échec/.test(claudeEtat) ? 'red' : 'blue'}>{claudeEtat}</Note>}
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
        </>)}
      </Etape>

      <Etape n={4} titre="SharePoint et centres destinataires" qui="Reliez la bibliothèque : les centres qui ont un mandat sont précochés" bloque={!aDiffuser.length}
        fait={!!lib && choisis.length > 0}
        resume={lib ? `${lib.name} — ${choisis.length} centre(s) sur ${clccs.length}` : ''}>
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
          {!lib && libMemo && <button className="btn btn-primary" onClick={reconnecterLib}>Reconnecter « {libMemo.name} »</button>}
          <button className="btn btn-outline" onClick={choisirLib}>{lib ? 'Changer de bibliothèque' : libMemo ? 'Choisir une autre bibliothèque' : 'Choisir la bibliothèque SharePoint synchronisée'}</button>
          {lib && <span style={{ fontSize: 13 }}><strong>{lib.name}</strong> — {clccs.length} centre(s)</span>}
        </div>
        {!lib && <Note>PRISM écrit dans le SharePoint par le même chemin que l'outil « Copie vers les CLCC » : le dossier de la bibliothèque synchronisé par OneDrive sur ce poste (ex. « Marchés Unicancer - Marchés attribués », dans <code>C:\Users\…\UNICANCER</code>). Une fois choisie, la bibliothèque est mémorisée. Pour un essai, utilisez d'abord « Marchés Unicancer - test ».</Note>}

        {lib && clccs.length > 0 && (
          <>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '14px 0 8px' }}>
              <span style={{ fontSize: 12.5, color: 'var(--text-2)' }}>Centres destinataires : {choisis.length} / {clccs.length}</span>
              <button className="btn btn-sm" onClick={() => setChoisis(clccs)}>Tous</button>
              <button className="btn btn-sm" onClick={() => setChoisis([])}>Aucun</button>
              <button className="btn btn-sm" onClick={() => setChoisis(clccs.filter(c => etatCentre(position?.parCentre[c]) === 'mandat' || mandatsSource.has(c)))} disabled={!position && !mandatsSource.size}>Ceux qui ont un mandat</button>
              {positionEtat && <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{positionEtat}</span>}
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--text-2)', background: 'var(--surface-subtle)', borderRadius: 8, padding: '8px 12px', marginBottom: 8 }}>
              {position
                ? <>Dans la bibliothèque, ce marché existe sous le nom <strong>« {position.libelle} »</strong> : {clccs.filter(c => etatCentre(position.parCentre[c]) === 'mandat').length} centre(s) avec mandat, {clccs.filter(c => position.parCentre[c]).length} avec un dossier. Les centres avec mandat sont précochés.</>
                : positionEtat ? 'Recherche du marché dans la bibliothèque…'
                : <>Ce marché n'existe encore chez aucun centre : c'est une première publication. {mandatsSource.size ? `${mandatsSource.size} centre(s) précoché(s) d'après les mandats trouvés dans le dossier de l'acheteur.` : "Aucun mandat nominatif trouvé dans le dossier de l'acheteur : cochez les centres à la main."}</>}
              {position && (() => {
                const rub = {}; clccs.forEach(c => (position.parCentre[c]?.rubriques || []).forEach(r => { rub[r] = (rub[r] || 0) + 1; }));
                const top = Object.entries(rub).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([r]) => r);
                const historique = top.some(r => /mandat|cadrage/i.test(r));
                return top.length ? <div style={{ marginTop: 4 }}>Rangement déjà en place chez les centres : {top.join(' · ')}.
                  {historique && modele !== 'historique' && <> <button className="btn btn-sm" style={{ marginLeft: 6 }} onClick={() => setModele('historique')}>Reprendre ce rangement</button></>}</div> : null;
              })()}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 4, marginBottom: 12 }}>
              {clccs.map(c => (
                <label key={c} style={{ fontSize: 12.5, display: 'flex', gap: 6, alignItems: 'center', cursor: 'pointer' }}>
                  <input type="checkbox" checked={choisis.includes(c)} onChange={() => setChoisis(s => s.includes(c) ? s.filter(x => x !== c) : [...s, c])} />
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c}</span>
                  {(() => {
                    const e = position ? etatCentre(position.parCentre[c]) : (mandatsSource.has(c) ? 'mandat' : null);
                    if (!e) return null;
                    const st = ETATS_CENTRE[e]; const n = position?.parCentre[c]?.fichiers;
                    return <span title={st.label + (n ? ` — ${n} fichier(s) déjà publiés` : '') + (!position && mandatsSource.has(c) ? " (mandat trouvé dans le dossier de l'acheteur)" : '')}
                      style={{ fontSize: 11, fontWeight: 700, padding: '1px 7px', borderRadius: 999, background: st.bg, color: st.color, border: `1px solid ${st.bord}`, whiteSpace: 'nowrap' }}>{st.signe} {e === 'mandat' ? 'mandat' : e === 'dossier' ? `${n} fichier(s)` : e === 'vide' ? 'vide' : 'aucun dossier'}</span>;
                  })()}
                </label>
              ))}
            </div>
            <label style={{ fontSize: 12.5, display: 'flex', gap: 6, alignItems: 'center' }}>
              <input type="checkbox" checked={creer} onChange={e => setCreer(e.target.checked)} />Créer les dossiers absents chez un centre
            </label>
            <label style={{ fontSize: 12.5, display: 'flex', gap: 6, alignItems: 'center', marginTop: 4 }}>
              <input type="checkbox" checked={ecraser} onChange={e => setEcraser(e.target.checked)} />Remplacer les fichiers déjà présents (SharePoint garde l'historique des versions)
            </label>

          </>
        )}
      </Etape>

      <Etape n={5} titre="Simulation puis copie" qui="La simulation montre ce qui sera copié ; la copie réelle ne se débloque qu'ensuite" bloque={!pret}
        fait={!!journal && !journal.dryRun} resume={journal ? (journal.dryRun ? 'Simulation faite — copie à lancer' : 'Copie terminée') : ''}>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginTop: 14, flexWrap: 'wrap' }}>
              <button className="btn btn-primary" onClick={() => lancer(true)} disabled={!pret || !!running}>Simuler (rien n'est copié)</button>
              <button className="btn btn-success" onClick={() => lancer(false)} disabled={!pret || !simule || !!running}>Copier vers les centres</button>
              <span style={{ fontSize: 12.5, color: 'var(--text-3)' }}>
                {running || (!aDiffuser.length ? 'Aucun fichier à publier : cochez les titulaires à l\'étape 2.' : !choisis.length ? 'Cochez au moins un centre.' : !simule ? 'La copie se débloque après une simulation.' : '')}
              </span>
            </div>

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

      {/* Vue d'ensemble : quels centres sur quels marchés, lue dans la bibliothèque */}
      {lib && clccs.length > 0 && (
        <div className="card" style={{ marginBottom: 16 }}><div className="card-body">
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <div style={{ flex: '1 1 300px', minWidth: 0 }}>
              <div style={{ fontSize: 15, fontWeight: 700 }}>Quels centres sont positionnés sur quels marchés ?</div>
              <div style={{ fontSize: 12.5, color: 'var(--text-3)' }}>Lu dans « {lib.name} » : un centre est positionné sur un marché quand son mandat y est déposé. Lecture seule.</div>
            </div>
            {matriceEtat && <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{matriceEtat}</span>}
            <button className="btn btn-outline" onClick={releverTout} disabled={matriceEtat.endsWith('…') || /^Lecture de tous/.test(matriceEtat)}>{matrice ? 'Relire la bibliothèque' : 'Afficher le tableau'}</button>
            {matrice && <button className="btn" onClick={exporterMatrice}>Exporter (Excel)</button>}
          </div>
          {matrice && (
            <>
              <div style={{ overflow: 'auto', maxHeight: '60vh', maxWidth: '100%', marginTop: 12, border: '1px solid var(--border)', borderRadius: 8 }}>
                <table style={{ borderCollapse: 'separate', borderSpacing: 0, fontSize: 12 }}>
                  <thead><tr>
                    <th style={{ position: 'sticky', left: 0, top: 0, zIndex: 3, background: '#fff', textAlign: 'left', padding: '6px 10px', minWidth: 230, borderBottom: '1px solid var(--border)' }}>Marché</th>
                    <th style={{ position: 'sticky', top: 0, zIndex: 2, background: '#fff', padding: '6px 6px', borderBottom: '1px solid var(--border)' }} title="Centres avec mandat / centres avec un dossier">Mandats</th>
                    {clccs.map(c => <th key={c} title={c} style={{ position: 'sticky', top: 0, zIndex: 2, background: '#fff', height: 92, verticalAlign: 'bottom', padding: '4px 0', minWidth: 26, borderBottom: '1px solid var(--border)' }}>
                      <span style={{ display: 'inline-block', writingMode: 'vertical-rl', transform: 'rotate(180deg)', fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap' }}>{c.split(' - ')[0]}</span></th>)}
                  </tr></thead>
                  <tbody>
                    {matrice.map((m, i) => {
                      const nouvelleFamille = i === 0 || matrice[i - 1].famille !== m.famille;
                      const etats = clccs.map(c => etatCentre(m.parCentre[c]));
                      const actif = position && position.cle === m.cle && position.famille === m.famille;
                      return (
                        <React.Fragment key={m.famille + m.cle}>
                          {nouvelleFamille && <tr><td colSpan={clccs.length + 2} style={{ position: 'sticky', left: 0, background: 'var(--surface-subtle)', fontWeight: 700, fontSize: 11.5, padding: '5px 10px', textTransform: 'uppercase', letterSpacing: '.04em' }}>{m.famille}</td></tr>}
                          <tr>
                            <td style={{ position: 'sticky', left: 0, zIndex: 1, background: actif ? 'var(--orange-soft)' : '#fff', padding: '4px 10px', borderBottom: '1px solid #f3f4f6', maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: actif ? 700 : 500 }} title={Object.keys(m.noms).join(' / ')}>{m.libelle}</td>
                            <td style={{ textAlign: 'center', borderBottom: '1px solid #f3f4f6', fontWeight: 700, whiteSpace: 'nowrap', padding: '0 6px' }}>{etats.filter(e => e === 'mandat').length}<span style={{ color: 'var(--text-3)', fontWeight: 500 }}> / {etats.filter(e => e !== 'absent').length}</span></td>
                            {clccs.map((c, j) => { const st = ETATS_CENTRE[etats[j]]; const n = m.parCentre[c]?.fichiers;
                              return <td key={c} style={{ textAlign: 'center', padding: 2, borderBottom: '1px solid #f3f4f6' }}>
                                <span title={`${c} — ${m.libelle} : ${st.label}${n ? ` (${n} fichier(s))` : ''}`} style={{ display: 'inline-flex', width: 20, height: 20, borderRadius: 5, alignItems: 'center', justifyContent: 'center', background: st.bg, color: st.color, border: `1px solid ${st.bord}`, fontSize: 11, fontWeight: 800 }}>{st.signe}</span></td>; })}
                          </tr>
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 11.5, color: 'var(--text-3)', marginTop: 8 }}>
                {Object.entries(ETATS_CENTRE).map(([k, st]) => <span key={k} style={{ display: 'inline-flex', gap: 5, alignItems: 'center' }}><span style={{ display: 'inline-flex', width: 16, height: 16, borderRadius: 4, alignItems: 'center', justifyContent: 'center', background: st.bg, color: st.color, border: `1px solid ${st.bord}`, fontSize: 10, fontWeight: 800 }}>{st.signe}</span>{st.label}</span>)}
                <span>Un même marché nommé différemment d'un centre à l'autre est regroupé par son code (PPE037, AL091…).</span>
              </div>
            </>
          )}
        </div></div>
      )}
    </div>
  );
}
