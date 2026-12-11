/**
 * ComparatifPrix.jsx
 * Récapitulatif des prix lus dans les bordereaux : lot par lot, classement des offres
 * sur les articles chiffrés par toutes, puis le détail article par article.
 */
import React, { useMemo, useState } from 'react';
import { synthesePrix } from './pipelineOffres.js';

const eur = v => (v == null ? '—' : v.toLocaleString('fr-FR', { style: 'currency', currency: 'EUR', maximumFractionDigits: 2 }));
const pct = v => (v == null ? '—' : v === 0 ? 'moins-disant' : '+' + (v * 100).toLocaleString('fr-FR', { maximumFractionDigits: 1 }) + ' %');
const LIMITE = 150;

export default function ComparatifPrix({ resultats }) {
  const lots = useMemo(() => synthesePrix(resultats), [resultats]);
  const [lotChoisi, setLotChoisi] = useState(null);
  const [recherche, setRecherche] = useState('');
  const [communsSeuls, setCommunsSeuls] = useState(false);
  const [tout, setTout] = useState(false);

  if (!lots.length) return null;
  const L = lots.find(l => l.libelle === lotChoisi) || lots[0];
  const noms = L.offres.map(o => o.fournisseur);
  const multi = noms.length > 1;
  const classe = L.classable;
  const maxPanier = Math.max(...L.offres.map(o => o.panier || 0));

  const q = recherche.trim().toLowerCase();
  const articles = L.articles.filter(a =>
    (!communsSeuls || a.nbPrix === noms.length) &&
    (!q || (a.designation + ' ' + a.ref).toLowerCase().includes(q)));
  const visibles = tout ? articles : articles.slice(0, LIMITE);

  return (
    <div style={{ marginBottom: 20 }}>
      {/* Choix du lot */}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 14 }}>
        {lots.map(l => {
          const actif = l.libelle === L.libelle;
          return (
            <button key={l.libelle} onClick={() => { setLotChoisi(l.libelle); setTout(false); }}
              style={{ padding: '6px 12px', borderRadius: 999, fontSize: 13, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit',
                border: '1px solid ' + (actif ? '#1e3a8a' : 'var(--border-strong, #d1d5db)'), background: actif ? '#1e3a8a' : '#fff', color: actif ? '#fff' : 'var(--text-1, #111827)' }}>
              {l.libelle} <span style={{ opacity: 0.75, fontWeight: 500 }}>· {l.offres.length} offre{l.offres.length > 1 ? 's' : ''}</span>
            </button>
          );
        })}
      </div>

      {/* Classement */}
      <div className="card" style={{ marginBottom: 14 }}>
        <div className="card-header" style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
          <span className="card-title">{L.libelle} : comparaison des offres</span>
          <span style={{ fontSize: 12.5, color: 'var(--text-2)' }}>
            {L.articles.length} article(s) chiffré(s){multi ? `, dont ${L.communs} chiffré(s) par toutes les offres` : ''}
          </span>
        </div>
        <div className="card-body" style={{ padding: 0 }}>
          <div className="table-container">
            <table className="table" style={{ fontSize: 13 }}>
              <thead>
                <tr>
                  {classe && <th style={{ width: 48 }}>Rang</th>}
                  <th>Offre</th>
                  <th style={{ textAlign: 'right' }}>Articles chiffrés</th>
                  {classe && <th style={{ textAlign: 'right' }}>Total HT sur les {L.communs} articles communs</th>}
                  {classe && <th style={{ minWidth: 160 }}>Écart au moins-disant</th>}
                  {multi && <th style={{ textAlign: 'right' }}>Articles au prix le plus bas</th>}
                </tr>
              </thead>
              <tbody>
                {L.offres.map((o, i) => (
                  <tr key={o.fournisseur}>
                    {classe && <td style={{ fontWeight: 700, color: i === 0 && o.panier != null ? '#15803d' : 'var(--text-2)' }}>{o.panier != null ? i + 1 : '—'}</td>}
                    <td>
                      <strong>{o.fournisseurBase}</strong>
                      {o.variante && <span style={{ marginLeft: 6, fontSize: 11.5, padding: '1px 7px', borderRadius: 999, background: '#ede9fe', color: '#5b21b6' }}>{o.variante}</span>}
                      {o.mentions > 0 && <div style={{ fontSize: 11.5, color: 'var(--text-3)' }}>{o.mentions} ligne(s) avec une mention (« inclus », « sur devis »…)</div>}
                    </td>
                    <td style={{ textAlign: 'right' }}>{o.articles}</td>
                    {classe && <td style={{ textAlign: 'right', fontWeight: 600 }}>{o.panier != null ? eur(o.panier) : '—'}</td>}
                    {classe && (
                      <td>
                        {o.panier != null ? (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <div style={{ flex: 1, height: 8, background: '#f1f5f9', borderRadius: 4, overflow: 'hidden', minWidth: 60 }}>
                              <div style={{ width: (maxPanier ? (o.panier / maxPanier) * 100 : 0) + '%', height: '100%', borderRadius: 4, background: o.ecart === 0 ? '#16a34a' : '#94a3b8' }} />
                            </div>
                            <span style={{ fontSize: 12, fontWeight: 600, color: o.ecart === 0 ? '#15803d' : 'var(--text-2)', whiteSpace: 'nowrap' }}>{pct(o.ecart)}</span>
                          </div>
                        ) : '—'}
                      </td>
                    )}
                    {multi && <td style={{ textAlign: 'right' }}>{o.moinsCher}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-3)', padding: '8px 14px' }}>
            {multi
              ? classe
                ? "Le classement porte sur les articles que toutes les offres ont chiffrés, pour comparer des prix comparables. Prix nets : prix remisé quand le bordereau le donne. Indicatif : il ne remplace pas la notation financière du RC."
                : `${L.communs ? `Seulement ${L.communs} article(s) chiffré(s) par toutes les offres` : "Aucun article chiffré par toutes les offres"} : chaque candidat a chiffré son propre catalogue, un classement sur si peu de lignes serait trompeur. Comparez article par article ci-dessous.`
              : 'Une seule offre chiffrée sur ce lot.'}
          </div>
        </div>
      </div>

      {/* Détail par article */}
      <details className="card" style={{ marginBottom: 14 }}>
        <summary style={{ cursor: 'pointer', padding: '12px 16px', fontWeight: 600, fontSize: 14 }}>
          Détail des prix article par article ({L.articles.length})
        </summary>
        <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', padding: '0 16px 10px' }}>
          <input placeholder="Rechercher un article…" value={recherche} onChange={e => { setRecherche(e.target.value); setTout(false); }}
            style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border-strong, #d1d5db)', fontSize: 13, minWidth: 240 }} />
          {multi && (
            <label style={{ fontSize: 13, display: 'flex', gap: 6, alignItems: 'center', cursor: 'pointer' }}>
              <input type="checkbox" checked={communsSeuls} onChange={e => setCommunsSeuls(e.target.checked)} />
              Articles chiffrés par toutes les offres seulement
            </label>
          )}
          <span style={{ fontSize: 12, color: 'var(--text-3)' }}>
            <span style={{ display: 'inline-block', width: 10, height: 10, background: '#dcfce7', border: '1px solid #16a34a', borderRadius: 2, marginRight: 4 }} />prix le plus bas
          </span>
        </div>
        <div className="table-container" style={{ maxHeight: 560, overflow: 'auto' }}>
          <table className="table" style={{ fontSize: 12.5 }}>
            <thead>
              <tr>
                <th style={{ position: 'sticky', left: 0, background: 'var(--surface, #fff)', minWidth: 260 }}>Article</th>
                {L.offres.map(o => <th key={o.fournisseur} style={{ textAlign: 'right', minWidth: 120 }}>{o.fournisseur}</th>)}
              </tr>
            </thead>
            <tbody>
              {visibles.map(a => (
                <tr key={a.cle}>
                  <td style={{ position: 'sticky', left: 0, background: 'var(--surface, #fff)' }}>
                    {a.designation || <em style={{ color: 'var(--text-3)' }}>sans désignation</em>}
                    {a.ref && <span style={{ color: 'var(--text-3)', marginLeft: 6, fontSize: 11.5 }}>{a.ref}</span>}
                  </td>
                  {L.offres.map(o => {
                    const x = a.par[o.fournisseur];
                    const bas = x?.net != null && a.min != null && x.net === a.min;
                    return (
                      <td key={o.fournisseur} style={{ textAlign: 'right', background: bas ? '#dcfce7' : undefined, fontWeight: bas ? 700 : 400, color: x?.net == null ? 'var(--text-3)' : undefined }}>
                        {x?.net != null ? eur(x.net) : x?.mention ? <span title={x.mention}>{x.mention.length > 18 ? x.mention.slice(0, 18) + '…' : x.mention}</span> : '—'}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {articles.length > visibles.length && (
          <div style={{ padding: '10px 16px' }}>
            <button className="btn btn-sm" onClick={() => setTout(true)}>Afficher les {articles.length - visibles.length} autres articles</button>
          </div>
        )}
      </details>
    </div>
  );
}
