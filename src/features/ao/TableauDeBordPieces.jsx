/**
 * TableauDeBordPieces.jsx
 * Tableau de bord de l'étape « Pièces reçues » : des graphiques cliquables qui se
 * filtrent entre eux (état des pièces, complétude par fournisseur, pièces manquantes,
 * lots), une matrice fournisseurs × pièces et le carnet des contacts.
 * Reçoit les fournisseurs déjà calculés par SyntheseOffresTab.
 */
import React, { useMemo, useState } from 'react';

// États : couleur réservée + signe + libellé (jamais la couleur seule)
const ETATS = {
  ok:       { label: 'Fournie',     pluriel: 'Fournies',     color: '#10b981', bg: '#ecfdf5', text: '#047857', signe: '✓' },
  partiel:  { label: 'Partielle',   pluriel: 'Partielles',   color: '#f59e0b', bg: '#fffbeb', text: '#b45309', signe: '!' },
  vide:     { label: 'Non remplie', pluriel: 'Non remplies', color: '#ef4444', bg: '#fef2f2', text: '#b91c1c', signe: '○' },
  manquant: { label: 'Non fournie', pluriel: 'Non fournies', color: '#9ca3af', bg: '#f3f4f6', text: '#4b5563', signe: '–' },
};
const ORDRE = ['ok', 'partiel', 'vide', 'manquant'];
const estLot = l => /^Lot \d+$/i.test(l);
const court = l => l.replace(/^AE Lot (\d+)$/i, 'AE lot $1').replace(/^Attestation /, 'Att. ').replace(/ signé$/, '').replace(/^Questionnaire /, 'Quest. ').replace(/^Documentation politique /, 'Politique ').replace(/^Engagement /, 'Eng. ');
const pct = t => Math.round(t * 100) + ' %';
const couleurTaux = t => t >= 0.9 ? '#10b981' : t >= 0.6 ? '#f59e0b' : '#ef4444';

const carte = { background: '#fff', border: '1px solid #e5e7eb', borderRadius: 12, padding: 16, minWidth: 0 };
const titre = { fontSize: 13, fontWeight: 700, color: '#111827' };
const sousTitre = { fontSize: 11.5, color: '#6b7280', marginTop: 2, marginBottom: 10 };

function Anneau({ parts, total, selection, onSelect }) {
  const R = 52, C = 2 * Math.PI * R; let cumul = 0;
  return (
    <svg viewBox="0 0 140 140" width="140" height="140" role="img" aria-label="Répartition des pièces obligatoires par état">
      <circle cx="70" cy="70" r={R} fill="none" stroke="#f3f4f6" strokeWidth="18" />
      {total > 0 && parts.filter(p => p.n > 0).map(p => {
        const frac = p.n / total; const dash = Math.max(frac * C - 2, 0.5); const offset = -cumul * C; cumul += frac;
        const estompe = selection && selection !== p.k;
        return (
          <circle key={p.k} cx="70" cy="70" r={R} fill="none" stroke={ETATS[p.k].color} strokeWidth={selection === p.k ? 22 : 18}
            strokeDasharray={`${dash} ${C - dash}`} strokeDashoffset={offset} transform="rotate(-90 70 70)"
            opacity={estompe ? 0.25 : 1} style={{ cursor: 'pointer', transition: 'opacity .2s' }} onClick={() => onSelect(p.k)}>
            <title>{`${ETATS[p.k].pluriel} : ${p.n} (${pct(frac)})`}</title>
          </circle>
        );
      })}
      <text x="70" y="66" textAnchor="middle" fontSize="22" fontWeight="700" fill="#111827">{total ? pct((parts.find(p => p.k === 'ok')?.n || 0) / total) : '—'}</text>
      <text x="70" y="84" textAnchor="middle" fontSize="10.5" fill="#6b7280">fournies</text>
    </svg>
  );
}

export default function TableauDeBordPieces({ fournisseurs, lots, familles, onOuvrir }) {
  const [fEtat, setFEtat] = useState('');       // état cliqué dans l'anneau
  const [fPiece, setFPiece] = useState('');     // pièce cliquée (barres ou en-tête de matrice)
  const [fLot, setFLot] = useState('');         // lot cliqué
  const [fFourn, setFFourn] = useState('');     // fournisseur cliqué
  const [toutes, setToutes] = useState(false);  // matrice : obligatoires seules ou toutes les pièces
  const [cellule, setCellule] = useState(null); // { f, p }
  const [volet, setVolet] = useState('matrice'); // matrice | contacts
  // Familles de pièces affichées dans le tableau : chacune se coche ou se décoche. Le détail des lots
  // (une colonne par lot et par acte d'engagement) n'est affiché d'office que s'il y a peu de lots.
  const [famVisibles, setFamVisibles] = useState(() => new Set(familles.map(f => f.key).filter(k => k !== 'lots' || lots.length <= 4)));
  const detailLots = famVisibles.has('lots');
  const basculerFamille = k => setFamVisibles(prev => { const n = new Set(prev); n.has(k) ? n.delete(k) : n.add(k); return n; });
  const [toutFourn, setToutFourn] = useState(false);   // liste « complétude » dépliée
  const [toutManq, setToutManq] = useState(false);     // liste « pièces à obtenir » dépliée
  const [rechContact, setRechContact] = useState('');
  const [copie, setCopie] = useState('');

  const basc = (set, v) => { set(x => x === v ? '' : v); setCellule(null); };
  const filtres = [
    fEtat && { k: 'etat', txt: 'État : ' + ETATS[fEtat].label, off: () => setFEtat('') },
    fPiece && { k: 'piece', txt: 'Pièce : ' + fPiece, off: () => setFPiece('') },
    fLot && { k: 'lot', txt: 'Lot ' + fLot, off: () => setFLot('') },
    fFourn && { k: 'fourn', txt: fFourn, off: () => setFFourn('') },
  ].filter(Boolean);
  const reinit = () => { setFEtat(''); setFPiece(''); setFLot(''); setFFourn(''); setCellule(null); };

  const garde = p => toutes || p.niveau === 'obligatoire';
  // Filtrage croisé : chaque visuel est calculé avec les filtres des AUTRES visuels
  const base = useMemo(() => fournisseurs.filter(f => !fLot || f.lotsPos.includes(fLot)), [fournisseurs, fLot]);
  const aLaPiece = (f, etat, piece) => f.pieces.some(p => garde(p) && (!piece || p.label === piece) && (!etat || p.etat === etat));
  const pourAnneau = base.filter(f => (!fFourn || f.nom === fFourn));
  const pourBarres = base.filter(f => !fEtat && !fPiece ? true : aLaPiece(f, fEtat, fPiece));
  const visibles = pourBarres.filter(f => !fFourn || f.nom === fFourn);

  const parts = ORDRE.map(k => ({ k, n: pourAnneau.reduce((s, f) => s + f.pieces.filter(p => garde(p) && (!fPiece || p.label === fPiece) && p.etat === k).length, 0) }));
  const totalPieces = parts.reduce((s, p) => s + p.n, 0);

  const manquantes = useMemo(() => {
    const m = new Map();
    for (const f of base.filter(x => !fFourn || x.nom === fFourn)) {
      for (const p of f.pieces) {
        if (!garde(p) || p.etat === 'ok' || estLot(p.label)) continue;
        if (fEtat && p.etat !== fEtat) continue;
        if (!m.has(p.label)) m.set(p.label, { label: p.label, n: 0, noms: [] });
        const e = m.get(p.label); e.n++; e.noms.push(f.nom);
      }
    }
    return [...m.values()].sort((a, b) => b.n - a.n).slice(0, 10);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, fFourn, fEtat, toutes]);
  const maxManq = Math.max(1, ...manquantes.map(x => x.n));

  const parLot = lots.map(n => ({ n, nb: fournisseurs.filter(f => f.lotsPos.includes(n)).length }));
  const maxLot = Math.max(1, ...parLot.map(x => x.nb));

  // Colonnes de la matrice : pièces présentes chez au moins un fournisseur visible, groupées par famille
  const colonnes = useMemo(() => {
    const vus = new Map();
    for (const f of visibles) for (const p of f.pieces) if (garde(p) && !vus.has(p.label)) vus.set(p.label, p.famille);
    const num = l => parseInt((l.match(/\d+/) || ['0'])[0], 10);
    return familles.filter(fa => famVisibles.has(fa.key)).map(fa => {
      const pieces = [...vus.entries()].filter(([, k]) => k === fa.key).map(([l]) => l);
      // Lots dans l'ordre numérique, chaque lot suivi de son acte d'engagement
      if (fa.key === 'lots') pieces.sort((a, b) => num(a) - num(b) || (estLot(a) ? -1 : 1));
      return { ...fa, pieces };
    }).filter(g => g.pieces.length);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibles, toutes, familles, famVisibles]);

  // Hauteur des en-têtes verticaux : calculée sur l'intitulé le plus long, pour qu'aucun ne soit coupé
  const hauteurEntete = Math.min(240, Math.max(110, Math.max(0, ...colonnes.flatMap(g => g.pieces.map(l => court(l).length))) * 7.2 + 24));
  const contacts = useMemo(() => fournisseurs.flatMap(f => (f.contacts?.length ? f.contacts : (f.contact?.mail || f.contact?.tel ? [f.contact] : []))
    .map(c => ({ ...c, fournisseur: f.nom }))), [fournisseurs]);
  const contactsVus = contacts.filter(c => (!fFourn || c.fournisseur === fFourn) && (!rechContact || [c.fournisseur, c.prenom, c.nom, c.fonction, c.mail].join(' ').toLowerCase().includes(rechContact.toLowerCase())));
  const copier = async (txt, quoi) => { try { await navigator.clipboard.writeText(txt); setCopie(quoi); setTimeout(() => setCopie(''), 1800); } catch { setCopie(''); } };

  const onglet = actif => ({ padding: '6px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit', border: 'none', background: 'none',
    borderBottom: '2px solid ' + (actif ? 'var(--orange)' : 'transparent'), color: actif ? 'var(--orange-h)' : '#6b7280' });

  return (
    <div style={{ minWidth: 0, maxWidth: '100%' }}>
      {/* Filtres actifs */}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', minHeight: 30, marginBottom: 10, fontSize: 12.5, color: '#6b7280' }}>
        {filtres.length === 0 ? <span>Cliquez sur un graphique, un lot ou une pièce : tout le tableau de bord se filtre.</span> : <>
          <span style={{ fontWeight: 600, color: '#374151' }}>Filtres :</span>
          {filtres.map(f => (
            <button key={f.k} onClick={f.off} style={{ display: 'inline-flex', gap: 6, alignItems: 'center', padding: '3px 10px', borderRadius: 999, border: '1px solid var(--orange)', background: 'var(--orange-soft)', color: 'var(--orange-h)', fontWeight: 600, fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' }}>
              {f.txt} <span aria-hidden>✕</span>
            </button>
          ))}
          <button onClick={reinit} style={{ border: 'none', background: 'none', textDecoration: 'underline', cursor: 'pointer', color: '#6b7280', fontFamily: 'inherit', fontSize: 12 }}>Tout afficher</button>
        </>}
        <label style={{ marginLeft: 'auto', display: 'inline-flex', gap: 6, alignItems: 'center', cursor: 'pointer' }}>
          <input type="checkbox" checked={toutes} onChange={e => setToutes(e.target.checked)} /> Inclure les pièces facultatives
        </label>
      </div>

      {/* Trois visuels */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 14, marginBottom: 14 }}>
        <div style={carte}>
          <div style={titre}>État des pièces{toutes ? '' : ' obligatoires'}</div>
          <div style={sousTitre}>{totalPieces} pièce(s) attendue(s){fFourn ? ' — ' + fFourn : ''}</div>
          <div style={{ display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap' }}>
            <Anneau parts={parts} total={totalPieces} selection={fEtat} onSelect={k => basc(setFEtat, k)} />
            <div style={{ flex: '1 1 120px', minWidth: 0 }}>
              {parts.map(p => (
                <button key={p.k} onClick={() => basc(setFEtat, p.k)} style={{ display: 'flex', width: '100%', gap: 8, alignItems: 'center', padding: '5px 6px', border: 'none', borderRadius: 6, cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5,
                  background: fEtat === p.k ? ETATS[p.k].bg : 'transparent', opacity: fEtat && fEtat !== p.k ? 0.5 : 1 }}>
                  <span style={{ width: 18, height: 18, borderRadius: 9, background: ETATS[p.k].bg, border: `1.5px solid ${ETATS[p.k].color}`, color: ETATS[p.k].text, fontSize: 11, fontWeight: 800, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{ETATS[p.k].signe}</span>
                  <span style={{ flex: 1, textAlign: 'left', color: '#374151' }}>{ETATS[p.k].pluriel}</span>
                  <strong style={{ color: '#111827' }}>{p.n}</strong>
                </button>
              ))}
            </div>
          </div>
        </div>

        <div style={carte}>
          <div style={titre}>Complétude par fournisseur</div>
          <div style={sousTitre}>{pourBarres.length} fournisseur(s) — les moins complets d'abord</div>
          <div>
            {[...pourBarres].sort((a, b) => a.taux - b.taux || a.nom.localeCompare(b.nom)).slice(0, toutFourn ? undefined : 8).map(f => (
              <button key={f.nom} onClick={() => basc(setFFourn, f.nom)} title={`${f.nom} : ${pct(f.taux)} des pièces obligatoires — ${f.aTraiter.length} à obtenir`}
                style={{ display: 'grid', gridTemplateColumns: 'minmax(70px, 34%) 1fr 42px', gap: 8, alignItems: 'center', width: '100%', padding: '3px 4px', border: 'none', borderRadius: 6, cursor: 'pointer', fontFamily: 'inherit',
                  background: fFourn === f.nom ? 'var(--orange-soft)' : 'transparent', opacity: fFourn && fFourn !== f.nom ? 0.45 : 1 }}>
                <span style={{ fontSize: 12, textAlign: 'left', color: '#374151', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.nom}</span>
                <span style={{ height: 10, borderRadius: 5, background: '#f3f4f6', overflow: 'hidden' }}><span style={{ display: 'block', height: '100%', width: Math.max(2, Math.round(f.taux * 100)) + '%', background: couleurTaux(f.taux), borderRadius: '0 4px 4px 0' }} /></span>
                <span style={{ fontSize: 12, fontWeight: 700, color: '#111827', textAlign: 'right' }}>{pct(f.taux)}</span>
              </button>
            ))}
            {!pourBarres.length && <div style={{ fontSize: 12.5, color: '#6b7280' }}>Aucun fournisseur pour ces filtres.</div>}
            {pourBarres.length > 8 && <button onClick={() => setToutFourn(v => !v)} style={{ border: 'none', background: 'none', color: '#6366f1', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit', padding: '4px 4px 0' }}>{toutFourn ? 'Réduire' : `Voir les ${pourBarres.length - 8} autres`}</button>}
          </div>
        </div>

        <div style={carte}>
          <div style={titre}>Pièces le plus souvent à obtenir</div>
          <div style={sousTitre}>Nombre de fournisseurs concernés</div>
          <div>
            {manquantes.slice(0, toutManq ? undefined : 8).map(m => (
              <button key={m.label} onClick={() => basc(setFPiece, m.label)} title={`${m.label} — à obtenir chez : ${m.noms.join(', ')}`}
                style={{ display: 'grid', gridTemplateColumns: 'minmax(90px, 44%) 1fr 26px', gap: 8, alignItems: 'center', width: '100%', padding: '3px 4px', border: 'none', borderRadius: 6, cursor: 'pointer', fontFamily: 'inherit',
                  background: fPiece === m.label ? 'var(--orange-soft)' : 'transparent', opacity: fPiece && fPiece !== m.label ? 0.45 : 1 }}>
                <span style={{ fontSize: 12, textAlign: 'left', color: '#374151', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{court(m.label)}</span>
                <span style={{ height: 10, borderRadius: 5, background: '#f3f4f6', overflow: 'hidden' }}><span style={{ display: 'block', height: '100%', width: Math.round(m.n / maxManq * 100) + '%', background: '#6366f1', borderRadius: '0 4px 4px 0' }} /></span>
                <span style={{ fontSize: 12, fontWeight: 700, color: '#111827', textAlign: 'right' }}>{m.n}</span>
              </button>
            ))}
            {!manquantes.length && <div style={{ fontSize: 12.5, color: '#047857', fontWeight: 600 }}>Rien à obtenir pour ces filtres.</div>}
            {manquantes.length > 8 && <button onClick={() => setToutManq(v => !v)} style={{ border: 'none', background: 'none', color: '#6366f1', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit', padding: '4px 4px 0' }}>{toutManq ? 'Réduire' : `Voir les ${manquantes.length - 8} autres`}</button>}
          </div>
        </div>
      </div>

      {/* Lots */}
      {lots.length > 1 && (
        <div style={{ ...carte, marginBottom: 14 }}>
          <div style={titre}>Candidats par lot</div>
          <div style={sousTitre}>Cliquez sur un lot pour ne garder que ses candidats</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(64px, 1fr))', gap: 8 }}>
            {parLot.map(l => (
              <button key={l.n} onClick={() => basc(setFLot, l.n)} title={`Lot ${l.n} : ${l.nb} candidat(s)`}
                style={{ border: '1px solid ' + (fLot === l.n ? 'var(--orange)' : '#e5e7eb'), background: fLot === l.n ? 'var(--orange-soft)' : '#fff', borderRadius: 8, padding: '6px 4px', cursor: 'pointer', fontFamily: 'inherit', opacity: fLot && fLot !== l.n ? 0.5 : 1 }}>
                <div style={{ height: 36, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
                  <span style={{ width: 18, height: Math.max(3, Math.round(l.nb / maxLot * 36)), background: l.nb ? '#6366f1' : '#e5e7eb', borderRadius: '4px 4px 0 0' }} />
                </div>
                <div style={{ fontSize: 13, fontWeight: 700, color: '#111827' }}>{l.nb}</div>
                <div style={{ fontSize: 11, color: '#6b7280' }}>Lot {l.n}</div>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Matrice / Contacts */}
      <div style={{ ...carte, padding: 0 }}>
        <div style={{ display: 'flex', gap: 4, alignItems: 'center', borderBottom: '1px solid #e5e7eb', padding: '0 10px', flexWrap: 'wrap' }}>
          <button style={onglet(volet === 'matrice')} onClick={() => setVolet('matrice')}>Pièces par fournisseur ({visibles.length})</button>
          <button style={onglet(volet === 'contacts')} onClick={() => setVolet('contacts')}>Contacts ({contacts.length})</button>
        </div>

        {volet === 'matrice' && (
          <div style={{ padding: 12 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
              <span style={{ fontSize: 12.5, fontWeight: 600, color: '#374151' }}>Familles affichées :</span>
              {familles.map(fa => {
                const on = famVisibles.has(fa.key);
                return (
                  <label key={fa.key} style={{ display: 'inline-flex', gap: 6, alignItems: 'center', padding: '4px 10px', borderRadius: 999, fontSize: 12.5, fontWeight: 600, cursor: 'pointer',
                    border: '1px solid ' + (on ? '#111827' : '#d1d5db'), background: on ? '#111827' : '#fff', color: on ? '#fff' : '#4b5563' }}>
                    <input type="checkbox" checked={on} onChange={() => basculerFamille(fa.key)} style={{ accentColor: '#f97316' }} />{fa.label}
                  </label>
                );
              })}
            </div>
            <div style={{ overflowX: 'auto', maxWidth: '100%', border: '1px solid #e5e7eb', borderRadius: 8 }}>
              <table style={{ borderCollapse: 'separate', borderSpacing: 0, fontSize: 12 }}>
                <thead>
                  <tr>
                    <th rowSpan={2} style={{ position: 'sticky', left: 0, zIndex: 3, background: '#111827', textAlign: 'left', padding: '8px 10px', minWidth: 150, color: '#fff', fontWeight: 700, verticalAlign: 'bottom' }}>Fournisseur</th>
                    <th rowSpan={2} style={{ background: '#111827', padding: '8px 8px', color: '#fff', fontWeight: 700, verticalAlign: 'bottom' }}>Total</th>
                    {!detailLots && <th rowSpan={2} style={{ background: '#111827', padding: '8px 8px', color: '#fff', fontWeight: 700, textAlign: 'left', verticalAlign: 'bottom' }}>Lots</th>}
                    {colonnes.map(g => <th key={g.key} colSpan={g.pieces.length} style={{ background: '#111827', padding: '7px 8px', fontSize: 11.5, fontWeight: 700, color: '#fff', borderLeft: '3px solid #f97316', whiteSpace: 'nowrap', textTransform: 'uppercase', letterSpacing: '.04em', textAlign: 'left' }}>{g.label}</th>)}
                  </tr>
                  <tr>
                    {colonnes.flatMap((g, gi) => g.pieces.map((l, li) => (
                      <th key={l} onClick={() => basc(setFPiece, l)} title={l + ' — cliquer pour filtrer sur cette pièce'}
                        style={{ background: fPiece === l ? '#f97316' : (gi % 2 ? '#374151' : '#1f2937'), height: hauteurEntete, verticalAlign: 'bottom', padding: '8px 0', cursor: 'pointer', minWidth: 32, borderLeft: li === 0 ? '3px solid #f97316' : '1px solid #4b5563' }}>
                        <span style={{ display: 'inline-block', writingMode: 'vertical-rl', transform: 'rotate(180deg)', fontWeight: 600, fontSize: 11.5, color: '#fff', whiteSpace: 'nowrap' }}>{court(l)}</span>
                      </th>
                    )))}
                  </tr>
                </thead>
                <tbody>
                  {[...visibles].sort((a, b) => a.taux - b.taux || a.nom.localeCompare(b.nom)).map(f => {
                    const idx = Object.fromEntries(f.pieces.map(p => [p.label, p]));
                    return (
                      <tr key={f.nom}>
                        <td style={{ position: 'sticky', left: 0, zIndex: 1, background: '#fff', padding: '4px 10px', borderBottom: '1px solid #f3f4f6', whiteSpace: 'nowrap' }}>
                          <button onClick={() => onOuvrir(f.nom)} title="Ouvrir la checklist détaillée de ce fournisseur" style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5, fontWeight: 700, color: '#111827', textDecoration: 'underline', textDecorationColor: '#d1d5db' }}>{f.nom}</button>{f.nonConforme && <span title="Dossier marqué « non conforme » par l'acheteur" style={{ marginLeft: 6, fontSize: 10.5, fontWeight: 700, color: '#b91c1c', border: '1px solid #fecaca', background: '#fef2f2', borderRadius: 4, padding: '1px 5px' }}>non conforme</span>}
                        </td>
                        <td style={{ textAlign: 'center', fontWeight: 700, color: '#111827', borderBottom: '1px solid #f3f4f6', padding: '0 8px', whiteSpace: 'nowrap' }}>
                          <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 4, background: couleurTaux(f.taux), marginRight: 5 }} />{pct(f.taux)}
                        </td>
                        {!detailLots && (
                          <td style={{ borderBottom: '1px solid #f3f4f6', padding: '3px 8px', whiteSpace: 'nowrap' }}>
                            {f.lotsPos.length ? f.lotsPos.map(n => {
                              const e = ETATS[f.lotEtat[n]] || ETATS.manquant;
                              return <button key={n} onClick={() => basc(setFLot, n)} title={`Lot ${n} — prix : ${f.lotEtat[n] === 'ok' ? 'renseignés' : f.lotEtat[n] === 'partiel' ? 'incomplets' : 'non renseignés'}`}
                                style={{ minWidth: 22, height: 20, marginRight: 3, padding: '0 4px', borderRadius: 5, border: `1px solid ${e.color}55`, background: e.bg, color: e.text, fontSize: 11, fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit', opacity: fLot && fLot !== n ? 0.3 : 1 }}>{n}</button>;
                            }) : <span style={{ color: '#9ca3af', fontSize: 11.5 }}>aucun lot détecté</span>}
                          </td>
                        )}
                        {colonnes.flatMap((g, gi) => g.pieces.map((l, li) => {
                          const p = idx[l];
                          const fond = { background: gi % 2 ? '#f9fafb' : '#fff', borderLeft: li === 0 ? '3px solid #fdba74' : 'none' };
                          if (!p) return <td key={l} style={{ borderBottom: '1px solid #f3f4f6', ...fond }} />;
                          const e = ETATS[p.etat]; const estompe = (fEtat && p.etat !== fEtat) || (fPiece && fPiece !== l);
                          const actif = cellule && cellule.f.nom === f.nom && cellule.p.label === l;
                          return (
                            <td key={l} style={{ textAlign: 'center', padding: 2, borderBottom: '1px solid #f3f4f6', ...fond }}>
                              <button onClick={() => setCellule(actif ? null : { f, p })} title={`${f.nom} — ${l} : ${e.label}`}
                                style={{ width: 22, height: 22, borderRadius: 6, border: actif ? '2px solid #111827' : `1px solid ${e.color}55`, background: e.bg, color: e.text, fontSize: 11, fontWeight: 800, cursor: 'pointer', padding: 0, opacity: estompe ? 0.2 : 1, fontFamily: 'inherit' }}>{e.signe}</button>
                            </td>
                          );
                        }))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {!visibles.length && <div style={{ padding: 14, fontSize: 13, color: '#6b7280' }}>Aucun fournisseur pour ces filtres.</div>}
            </div>
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center', marginTop: 10, fontSize: 11.5, color: '#6b7280' }}>
              {ORDRE.map(k => <span key={k} style={{ display: 'inline-flex', gap: 5, alignItems: 'center' }}><span style={{ width: 16, height: 16, borderRadius: 4, background: ETATS[k].bg, border: `1px solid ${ETATS[k].color}55`, color: ETATS[k].text, fontSize: 10, fontWeight: 800, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>{ETATS[k].signe}</span>{ETATS[k].label}</span>)}
              <span>Case vide : pièce non concernée.</span>
              {!colonnes.length && <span style={{ color: '#b45309' }}>Aucune famille cochée : cochez-en une au-dessus du tableau.</span>}
            </div>
            {cellule && (
              <div style={{ marginTop: 12, padding: '10px 14px', borderRadius: 10, background: ETATS[cellule.p.etat].bg, border: `1px solid ${ETATS[cellule.p.etat].color}55`, display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
                <div style={{ flex: '1 1 260px', minWidth: 0, fontSize: 13, color: '#111827' }}>
                  <strong>{cellule.f.nom}</strong> — {cellule.p.label} : <strong style={{ color: ETATS[cellule.p.etat].text }}>{ETATS[cellule.p.etat].label}</strong>
                  {cellule.p.niveau === 'facultative' && <span style={{ color: '#6b7280' }}> (facultative)</span>}
                  {(cellule.p.detail || cellule.p.fichier) && <div style={{ fontSize: 12, color: '#4b5563', overflowWrap: 'anywhere' }}>{[cellule.p.detail, cellule.p.fichier && 'Fichier : ' + cellule.p.fichier.split('/').pop()].filter(Boolean).join(' · ')}</div>}
                  {cellule.p.ecart && <div style={{ fontSize: 12, color: '#5b21b6', overflowWrap: 'anywhere' }}>{cellule.p.ecart.texte}{cellule.p.ecart.fichier ? ` : « ${cellule.p.ecart.fichier.split('/').pop()} »` : ''}</div>}
                </div>
                <button className="btn btn-sm" onClick={() => onOuvrir(cellule.f.nom)}>Ouvrir la checklist de {cellule.f.nom}</button>
              </div>
            )}
          </div>
        )}

        {volet === 'contacts' && (
          <div style={{ padding: 12 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
              <input value={rechContact} onChange={e => setRechContact(e.target.value)} placeholder="Rechercher un nom, un fournisseur, une fonction…" style={{ flex: '1 1 240px', minWidth: 0, padding: '7px 10px', fontSize: 13, border: '1px solid #e5e7eb', borderRadius: 8 }} />
              <button className="btn btn-sm" disabled={!contactsVus.some(c => c.mail)} onClick={() => copier([...new Set(contactsVus.map(c => c.mail).filter(Boolean))].join('; '), 'mails')}>{copie === 'mails' ? 'Adresses copiées' : `Copier les ${new Set(contactsVus.map(c => c.mail).filter(Boolean)).size} adresses`}</button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))', gap: 10 }}>
              {contactsVus.map((c, i) => (
                <div key={i} style={{ border: '1px solid #e5e7eb', borderRadius: 10, padding: '10px 12px', minWidth: 0 }}>
                  <button onClick={() => onOuvrir(c.fournisseur)} style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit', fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.04em', color: '#6366f1' }}>{c.fournisseur}</button>
                  <div style={{ fontSize: 14, fontWeight: 700, color: '#111827', marginTop: 2 }}>{[c.prenom, c.nom].filter(Boolean).join(' ') || 'Contact'}</div>
                  {c.fonction && <div style={{ fontSize: 12, color: '#6b7280' }}>{c.fonction}</div>}
                  {c.mail && <div style={{ fontSize: 12.5, marginTop: 4, overflowWrap: 'anywhere' }}><a href={'mailto:' + c.mail}>{c.mail}</a></div>}
                  {c.tel && <div style={{ fontSize: 12.5 }}><a href={'tel:' + String(c.tel).replace(/\s/g, '')}>{c.tel}</a></div>}
                </div>
              ))}
              {!contactsVus.length && <div style={{ fontSize: 13, color: '#6b7280' }}>{contacts.length ? 'Aucun contact ne correspond.' : 'Aucun contact identifié dans les dossiers (fiche contacts absente ou illisible).'}</div>}
            </div>
            <div style={{ fontSize: 11.5, color: '#6b7280', marginTop: 8 }}>Contacts lus dans les fiches contacts des offres : à vérifier avant tout envoi.</div>
          </div>
        )}
      </div>
    </div>
  );
}
