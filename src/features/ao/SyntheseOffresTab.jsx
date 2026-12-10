/**
 * SyntheseOffresTab.jsx
 * Étape « Pièces reçues » du module d'analyse.
 *   - indicateurs cliquables ;
 *   - liste des fournisseurs à gauche, checklist verticale détaillée à droite ;
 *   - vue d'ensemble (fournisseurs × familles de pièces) et tableau complet ;
 *   - réglage des pièces exigées (obligatoire / facultative / non demandée) ;
 *   - analyse par Claude (session Claude Code du poste), appliquée automatiquement et mémorisée par dossier ;
 *   - taux de remplissage des questionnaires technique et RSE (lus dans les classeurs) ;
 *   - préparation de la demande de compléments.
 */
import React, { useState, useMemo, useEffect, useRef } from 'react';
import { extractTextFromFile } from '../../utils/analysePipeline/pdfContact.js';
import { getAllFiles, detectDocs } from '../../utils/analyseFolder';
import { groupFiles, compact } from '../../utils/classementClcc';
import TableauDeBordPieces from './TableauDeBordPieces';

const SKIP_DIRS = /(^|\/)(standardis[eé]s|compilation|__pycache__)(\/|$)/i;
const estLot = l => /^Lot \d+$/i.test(l);
// Pièces dont l'état dépend du contenu (prix renseignés) : Claude ne les juge pas sur le nom
// (l'optimisation tarifaire est un onglet du classeur BPU, invisible dans les noms de fichiers)
const HORS_CLAUDE = l => estLot(l) || l === 'Lots positionnés' || l === 'Optim. Tarifaire';

const ETATS = {
  ok:       { label: 'Fournie',      color: '#10b981', bg: '#ecfdf5', text: '#047857', signe: '✓' },
  partiel:  { label: 'Partielle',    color: '#f59e0b', bg: '#fffbeb', text: '#b45309', signe: '!' },
  vide:     { label: 'Non remplie',  color: '#ef4444', bg: '#fef2f2', text: '#b91c1c', signe: '○' },
  manquant: { label: 'Non fournie',  color: '#9ca3af', bg: '#f3f4f6', text: '#4b5563', signe: '–' },
};

const FAMILLES = [
  { key: 'lots',    label: 'Lots et prix',    match: l => /^(Lot \d|AE Lot)/i.test(l) },
  { key: 'offre',   label: 'Offre technique', match: l => /^(QT|BPU|Optim|Chiffrage|Mémoire|Brochures|Certificats de visites|Contrat maintenance|Rétroplanning|Partenariat)/i.test(l) },
  { key: 'rse',     label: 'RSE et qualité',  match: l => /RSE|références|qualité|formation|vigilance|Cyber|ISO|Marquage/i.test(l) },
  { key: 'contact', label: 'Contacts',        match: l => /^Fiche Contacts/i.test(l) },
  { key: 'admin',   label: 'Administratif',   match: () => true },
];
const familleDe = label => FAMILLES.find(f => f.match(label)).key;

// Par défaut : le socle commun des marchés Unicancer est obligatoire, le reste facultatif.
const OBLIGATOIRE_DEFAUT = /^(QT$|QT \(|BPU$|BPU \(|Mémoire technique|Questionnaire RSE|CCAP signé|CCTP signé|RC signé|DC1|DC2|ATTRI1|AE Lot|Lot \d|Engagement confidentialité|Attestation (fiscale|sociale|assurance)|KBIS|RIB|Fiche Contacts)/i;
const NIVEAUX = [['obligatoire', 'Obligatoire'], ['facultative', 'Facultative'], ['ignoree', 'Non demandée']];

const nomLong = l => l.replace(/^AE Lot (\d+)$/i, "Acte d'engagement — lot $1").replace(/^QT$/, 'Questionnaire technique (QT)').replace(/^BPU$/, 'Bordereau de prix unitaires (BPU)');

function etatDe(v) {
  const s = String(v ?? '').toLowerCase().trim();
  if (s === 'x') return 'ok';
  if (s.startsWith('partiel')) return 'partiel';
  if (s === 'vide') return 'vide';
  if (s === 'non fourni') return 'manquant';
  return null; // non concerné (lot non positionné, cellule vide)
}
const fraction = v => (String(v).match(/\d+\/\d+/) || [''])[0];
/** Libellé d'état en toutes lettres ; pour un lot, l'état porte sur les prix du bordereau. */
function libelle(p) {
  if (estLot(p.label)) {
    if (p.etat === 'ok') return 'Positionné — prix renseignés';
    if (p.etat === 'partiel') return `Positionné — prix incomplets${fraction(p.valeur) ? ' (' + fraction(p.valeur) + ' lignes)' : ''}`;
    if (p.etat === 'vide') return 'Positionné — prix non renseignés';
    return 'Bordereau de prix non fourni';
  }
  if (p.complement) return 'Fournie en complément';
  return p.etat === 'partiel' && fraction(p.valeur) ? `Partielle (${fraction(p.valeur)})` : ETATS[p.etat].label;
}

const couleurTaux = t => t >= 0.9 ? '#10b981' : t >= 0.6 ? '#f59e0b' : '#ef4444';
const pct = t => Math.round(t * 100) + ' %';
const score = p => p.etat === 'ok' ? 1 : p.etat === 'partiel' ? 0.5 : 0;
// Une pièce facultative non fournie n'encombre pas la checklist : elle est citée en fin de famille
const masquee = p => p.niveau === 'facultative' && p.etat === 'manquant' && !p.ecart;

const Barre = ({ taux, hauteur = 6 }) => (
  <div style={{ height: hauteur, borderRadius: hauteur, background: '#eef0f4', overflow: 'hidden' }}>
    <div style={{ width: Math.round(taux * 100) + '%', height: '100%', background: couleurTaux(taux), transition: 'width .3s' }} />
  </div>
);

function Indicateur({ label, valeur, detail, actif, onClick, accent }) {
  return (
    <button onClick={onClick} style={{
      textAlign: 'left', background: '#fff', borderRadius: 12, padding: '12px 14px', cursor: onClick ? 'pointer' : 'default',
      border: actif ? `2px solid ${accent}` : '1px solid #e5e7eb', fontFamily: 'inherit', position: 'relative', overflow: 'hidden', minWidth: 0,
    }}>
      <div style={{ position: 'absolute', top: 0, left: 0, width: 4, height: '100%', background: accent }} />
      <div style={{ fontSize: 11, color: '#6b7280', textTransform: 'uppercase', letterSpacing: '.05em', fontWeight: 600 }}>{label}</div>
      <div style={{ fontSize: 24, fontWeight: 700, color: '#111827', marginTop: 2 }}>{valeur}</div>
      {detail && <div style={{ fontSize: 11.5, color: '#6b7280', marginTop: 2 }}>{detail}</div>}
    </button>
  );
}

const Pastille = ({ etat, children, title }) => {
  const e = ETATS[etat];
  return <span title={title} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '3px 9px', borderRadius: 999, fontSize: 11.5, fontWeight: 600, background: e.bg, color: e.text, whiteSpace: 'nowrap' }}>
    <span style={{ width: 6, height: 6, borderRadius: 3, background: e.color }} />{children}
  </span>;
};
const Rond = ({ etat }) => {
  const e = ETATS[etat];
  return <span style={{ width: 22, height: 22, borderRadius: 11, background: e.bg, color: e.text, border: `1.5px solid ${e.color}`, fontSize: 12, fontWeight: 800, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{e.signe}</span>;
};

export default function SyntheseOffresTab({ annuaire, edits = {}, docLabels = [], marche, dirHandle, setCell, renderTableau, lecture }) {
  const [filtre, setFiltre] = useState('tous');        // tous | complets | relancer | prix | contact | ecarts
  const [lot, setLot] = useState('');
  const [recherche, setRecherche] = useState('');
  const [vue, setVue] = useState('bord');               // bord | fournisseur | tableau
  const [selection, setSelection] = useState(null);
  const [reglage, setReglage] = useState(false);
  const [copie, setCopie] = useState(false);

  // ── Pièces exigées pour ce marché ──
  const cleExig = 'gm-exigences-' + (marche?.id || 'x');
  const [exigences, setExigences] = useState(() => { try { return JSON.parse(localStorage.getItem(cleExig) || '{}'); } catch { return {}; } });
  const niveau = l => exigences[l] || (OBLIGATOIRE_DEFAUT.test(l) ? 'obligatoire' : 'facultative');
  const setNiveau = (l, n) => setExigences(prev => {
    const next = { ...prev, [l]: n };
    try { localStorage.setItem(cleExig, JSON.stringify(next)); } catch { /* quota */ }
    return next;
  });

  // ── Analyse par Claude (session Claude Code du poste, via claude -p) ──
  const cleClaude = 'gm-claude-analyse-' + (marche?.id || 'x');
  const [claude, setClaude] = useState(() => { try { return JSON.parse(localStorage.getItem(cleClaude) || 'null'); } catch { return null; } });
  const [claudeEtat, setClaudeEtat] = useState({ encours: false, message: '', erreur: '' });

  // ── Taux de remplissage des questionnaires (lus dans les classeurs, sans Claude) ──
  // Repris de la lecture automatique des offres (une seule lecture des fichiers, faite après l'analyse)
  const remplissage = useMemo(() => {
    const out = {};
    for (const [label, rs] of [['QT', lecture?.qt], ['Questionnaire RSE', lecture?.rse]]) {
      for (const r of rs || []) {
        if (r.variante) continue; // les variantes ne changent pas l'état de la pièce du fournisseur
        const secs = Object.values(r.sections || {});
        const t = secs.reduce((n, x) => n + (x.stats?.total || 0), 0), a = secs.reduce((n, x) => n + (x.stats?.answered || 0), 0);
        if (t > 0) (out[label] ??= {})[compact(r.fournisseur)] = { a, t };
      }
    }
    return out;
  }, [lecture]);

  // ── Pièces exigées proposées par Claude à partir du règlement de consultation ──
  const [rcEtat, setRcEtat] = useState('');
  async function proposerDepuisRc(file) {
    if (!file) return;
    setRcEtat('Lecture du règlement de consultation…');
    try {
      const texte = await extractTextFromFile(file);
      if (texte.trim().length < 200) throw new Error('aucun texte lisible dans ce fichier (PDF scanné ?).');
      setRcEtat('Claude lit le règlement de consultation…');
      const res = await fetch('/api/claude/exigences', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ texte, pieces: docLabels.filter(l => l !== 'Lots positionnés' && !estLot(l)) }),
      });
      const d = await res.json().catch(() => ({ error: 'réponse illisible du serveur PRISM' }));
      if (!res.ok) throw new Error(d.error || res.statusText);
      const next = { ...exigences };
      for (const e of d.exigences || []) next[e.piece] = e.niveau;
      setExigences(next);
      try { localStorage.setItem(cleExig, JSON.stringify(next)); } catch { /* quota */ }
      const nb = n => (d.exigences || []).filter(e => e.niveau === n).length;
      setRcEtat(`Proposition appliquée d'après « ${file.name} » : ${nb('obligatoire')} obligatoires, ${nb('facultative')} facultatives, ${nb('ignoree')} non demandées. À relire ci-dessous.`);
    } catch (e) {
      setRcEtat('Échec : ' + (e instanceof TypeError ? 'serveur PRISM injoignable.' : (e?.message || e)));
    }
  }
  const [claudeDispo, setClaudeDispo] = useState(null);
  // Claude fait foi : analyse lancée d'elle-même pour chaque nouveau dossier, états appliqués sans arbitrage
  const [autoClaude, setAutoClaude] = useState(() => { try { return localStorage.getItem('gm-claude-auto') !== 'non'; } catch { return true; } });
  const basculerAuto = v => { setAutoClaude(v); try { localStorage.setItem('gm-claude-auto', v ? 'oui' : 'non'); } catch { /* rien */ } };
  const dejaLance = useRef('');
  useEffect(() => {
    fetch('/api/claude/etat').then(r => r.json()).then(d => setClaudeDispo(!!d.disponible)).catch(() => setClaudeDispo(false));
  }, []);

  async function analyserAvecClaude() {
    if (!dirHandle) return;
    setClaudeEtat({ encours: true, message: 'Lecture de la liste des fichiers…', erreur: '' });
    try {
      const fichiers = (await getAllFiles(dirHandle)).filter(f => !SKIP_DIRS.test(f.path)).map(f => f.path);
      const parFournisseur = new Map();
      for (const it of groupFiles(fichiers)) {
        if (!it.fournisseur) continue;
        const k = compact(it.fournisseur);
        if (!parFournisseur.has(k)) parFournisseur.set(k, { nom: it.fournisseur, fichiers: [] });
        parFournisseur.get(k).fichiers.push(it.path);
      }
      const tous = [...parFournisseur.values()];
      if (!tous.length) throw new Error('aucun dossier fournisseur trouvé dans le dossier sélectionné.');
      // Environ 200 fichiers par appel. Un dossier plus gros est découpé en plusieurs parts du même
      // fournisseur (sinon la fin de sa liste n'est pas lue), jamais deux parts dans le même appel.
      const MAX = 200, parts = [];
      for (const f of tous) {
        const fs = [...f.fichiers].sort();
        if (fs.length <= MAX) parts.push({ nom: f.nom, fichiers: fs });
        else for (let i = 0; i < fs.length; i += MAX) parts.push({ nom: f.nom, fichiers: fs.slice(i, i + MAX) });
      }
      const paquets = []; let courant = [], n = 0;
      for (const part of parts) {
        if (courant.length && (n + part.fichiers.length > MAX || courant.some(x => x.nom === part.nom))) { paquets.push(courant); courant = []; n = 0; }
        courant.push(part); n += part.fichiers.length;
      }
      if (courant.length) paquets.push(courant);

      const pieces = docLabels.filter(l => !HORS_CLAUDE(l) && niveau(l) !== 'ignoree');
      const nomMarche = [marche?.reference, marche?.nom].filter(Boolean).join(' ');
      const appel = async (route, corps) => {
        const res = await fetch('/api/claude/' + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corps) });
        const d = await res.json().catch(() => ({ error: 'réponse illisible du serveur PRISM' }));
        if (!res.ok) throw new Error(d.error || res.statusText);
        return d;
      };
      const resultats = {};
      for (let i = 0; i < paquets.length; i++) {
        setClaudeEtat({ encours: true, message: `Claude analyse les dossiers… ${i + 1}/${paquets.length} (${paquets[i].map(f => f.nom).slice(0, 3).join(', ')}${paquets[i].length > 3 ? '…' : ''})`, erreur: '' });
        const d = await appel('analyse', { marche: nomMarche, pieces, fournisseurs: paquets[i] });
        for (const r of d.resultats || []) {
          const k = compact(r.fournisseur);
          const e = (resultats[k] ??= { nom: r.fournisseur, lots: [], remarques: [], pieces: {}, verifs: {} });
          e.lots = [...new Set([...e.lots, ...(r.lots || [])])].sort((x, y) => x - y);
          e.remarques = [...e.remarques, ...(r.remarques || [])].slice(0, 4);
          // Fusion des parts d'un même fournisseur : « fourni » l'emporte sur « douteux »
          for (const p of r.pieces) if (!e.pieces[p.piece] || (e.pieces[p.piece].etat !== 'fourni' && p.etat === 'fourni')) e.pieces[p.piece] = p;
        }
      }

      // Contre-vérification : les pièces que le module détecte et que Claude n'a pas retenues lui sont
      // resoumises avec les seuls fichiers qui ont déclenché la détection (Claude n'est pas infaillible sur les gros dossiers).
      const lotsConnus = docLabels.map(l => (l.match(/^Lot (\d+)$/i) || [])[1]).filter(Boolean).map(x => ({ num: parseInt(x, 10) }));
      const cas = [];
      annuaire.forEach((r0, i) => {
        const r = { ...r0, ...(edits[i] || {}) };
        const k0 = compact(r['Nom fournisseur']);
        const k = resultats[k0] ? k0 : Object.keys(resultats).find(x => x.includes(k0) || k0.includes(x));
        const groupe = parFournisseur.get(k);
        if (!k || !groupe) return;
        for (const l of pieces) {
          if (/^AE Lot \d+$/.test(l) || resultats[k].pieces[l]) continue;
          const e = etatDe(r[l]);
          if (!e || e === 'manquant') continue;
          const candidats = groupe.fichiers.filter(f => detectDocs([{ path: f, name: f.split('/').pop() }], lotsConnus)[l]).slice(0, 6);
          if (candidats.length) cas.push({ k, fournisseur: groupe.nom, piece: l, fichiers: candidats });
        }
      });
      for (let i = 0; i < cas.length; i += 60) {
        const lotCas = cas.slice(i, i + 60);
        setClaudeEtat({ encours: true, message: `Contre-vérification par Claude… ${Math.min(i + 60, cas.length)}/${cas.length} pièce(s) à confirmer`, erreur: '' });
        try {
          const d = await appel('verification', { marche: nomMarche, cas: lotCas.map(({ fournisseur, piece, fichiers: fx }) => ({ fournisseur, piece, fichiers: fx })) });
          for (const v of d.verifications || []) {
            const c = lotCas.find(x => x.fournisseur === v.fournisseur && x.piece === v.piece); if (!c) continue;
            resultats[c.k].verifs[v.piece] = { etat: v.etat, raison: v.raison };
            if (v.etat !== 'absent') resultats[c.k].pieces[v.piece] = { piece: v.piece, etat: v.etat, fichier: v.fichier, raison: v.raison, verifie: true };
          }
        } catch { /* la contre-vérification est un complément : son échec ne bloque pas l'analyse */ }
      }
      const out = { date: new Date().toISOString(), dossier: dirHandle.name, nbFichiers: fichiers.length, resultats };
      setClaude(out);
      try { localStorage.setItem(cleClaude, JSON.stringify(out)); } catch { /* quota */ }
      setClaudeEtat({ encours: false, message: '', erreur: '' });
    } catch (e) {
      setClaudeEtat({ encours: false, message: '', erreur: e instanceof TypeError ? 'serveur PRISM injoignable — relancez PRISM par le raccourci du bureau.' : (e?.message || String(e)) });
    }
  }
  // Arbitrages déjà rendus sur un avis de Claude : { "fournisseur|pièce": 'x' | 'non fourni' }
  const cleArb = 'gm-claude-arbitrages-' + (marche?.id || 'x');
  const [arbitrages, setArbitrages] = useState(() => { try { return JSON.parse(localStorage.getItem(cleArb) || '{}'); } catch { return {}; } });
  function retenir(liste) { // liste : [{ f, p }]
    if (!setCell || !liste.length) return;
    const next = { ...arbitrages };
    for (const { f, p } of liste) { setCell(f.idx, p.label, p.ecart.retenir); next[f.nom + '|' + p.label] = p.ecart.retenir; }
    setArbitrages(next);
    try { localStorage.setItem(cleArb, JSON.stringify(next)); } catch { /* quota */ }
  }
  const avisClaude = nom => {
    if (!claude || (claude.dossier && dirHandle && claude.dossier !== dirHandle.name)) return null; // résultat d'un autre dossier
    const k = compact(nom), r = claude.resultats;
    return r[k] || r[Object.keys(r).find(x => x.includes(k) || k.includes(x))] || null;
  };

  // ── Données ──
  const data = useMemo(() => {
    const rows = annuaire.map((r, i) => ({ ...r, ...(edits[i] || {}), _idx: i }));
    const suivies = docLabels.filter(l => l !== 'Lots positionnés' && niveau(l) !== 'ignoree');
    const lots = docLabels.map(l => (l.match(/^Lot (\d+)$/i) || [])[1]).filter(Boolean);

    const fournisseurs = rows.map(r => {
      const avis = avisClaude(r['Nom fournisseur']);
      const pieces = suivies.map(l => {
        const p = { label: l, famille: familleDe(l), etat: etatDe(r[l]), valeur: r[l], niveau: niveau(l) };
        if (p.etat === 'ok' && (r._enComplement || []).includes(l)) p.complement = true;
        // Questionnaire présent mais peu ou pas rempli (moins de 80 % de réponses)
        const rq = remplissage[l]?.[compact(r['Nom fournisseur'])];
        if (rq && p.etat === 'ok') {
          p.detail = `${rq.a}/${rq.t} réponses`;
          if (rq.a === 0) p.etat = 'vide';
          else if (rq.a / rq.t < 0.8) { p.etat = 'partiel'; p.valeur = `partiel ${rq.a}/${rq.t}`; }
        }
        if (avis && !HORS_CLAUDE(l) && p.etat) {
          const c = avis.pieces[l];
          const present = p.etat !== 'manquant';
          if (c?.etat === 'fourni' && !present) p.ecart = { texte: "Claude l'a repérée", fichier: c.fichier, raison: c.raison, retenir: 'x', certain: true };
          else if (c?.etat === 'douteux' && !present) p.ecart = { texte: 'Claude a un doute', fichier: c.fichier, raison: c.raison, retenir: 'x' };
          else if (!c && present) {
            const v = avis.verifs?.[l];
            p.ecart = v?.etat === 'absent'
              ? { texte: 'Claude a relu les fichiers candidats et ne retient pas cette pièce', raison: v.raison, retenir: 'non fourni', certain: true }
              : { texte: 'Claude ne la retrouve pas dans les noms de fichiers', retenir: 'non fourni' }; // non contre-vérifiée (aucun fichier candidat par le nom) : à arbitrer, jamais appliquée d'office
          }
          else if (c?.fichier) p.fichier = c.fichier;
        }
        if (!p.ecart && arbitrages[r['Nom fournisseur'] + '|' + l]) p.arbitre = true;
        return p;
      }).filter(p => p.etat);
      const oblig = pieces.filter(p => p.niveau === 'obligatoire');
      const taux = oblig.length ? oblig.reduce((s, p) => s + score(p), 0) / oblig.length : 1;
      const parFamille = {};
      for (const f of FAMILLES) {
        const ps = pieces.filter(p => p.famille === f.key);
        const po = ps.filter(p => p.niveau === 'obligatoire');
        if (ps.length) parFamille[f.key] = { pieces: ps, nbOblig: po.length, taux: po.length ? po.reduce((s, p) => s + score(p), 0) / po.length : null };
      }
      const lotsPos = lots.filter(n => etatDe(r['Lot ' + n]));
      return {
        nom: r['Nom fournisseur'], idx: r._idx, pieces, taux, parFamille, lotsPos,
        aTraiter: oblig.filter(p => p.etat !== 'ok'),
        ecarts: pieces.filter(p => p.ecart), remarques: avis?.remarques || [], analyseClaude: !!avis,
        prixIncomplet: pieces.some(p => estLot(p.label) && p.etat !== 'ok'),
        contact: { prenom: r.PRENOM, nom: r.NOM, fonction: r.FONCTION, tel: r.TEL, mail: r.MAIL },
        contacts: r._contacts || [],
        nonConforme: !!r._nonConforme,
        lotEtat: Object.fromEntries(lotsPos.map(n => [n, etatDe(r['Lot ' + n])])),
      };
    });
    return { fournisseurs, lots, nbOblig: suivies.filter(l => niveau(l) === 'obligatoire').length };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [annuaire, edits, docLabels, claude, exigences, arbitrages, remplissage, dirHandle]);

  const { fournisseurs, lots, nbOblig } = data;

  // Lancement automatique : une fois par dossier, tant qu'aucun résultat mémorisé ne lui correspond
  const claudeDuDossier = !!claude && (!claude.dossier || claude.dossier === dirHandle?.name);
  useEffect(() => {
    if (!autoClaude || claudeDispo !== true || !dirHandle || !annuaire.length || claudeEtat.encours) return;
    if (claudeDuDossier || dejaLance.current === dirHandle.name) return;
    dejaLance.current = dirHandle.name;
    analyserAvecClaude();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoClaude, claudeDispo, dirHandle, annuaire.length, claudeDuDossier, claudeEtat.encours]);

  // Application automatique des avis tranchés de Claude (les « doutes » restent à arbitrer)
  useEffect(() => {
    if (!autoClaude || !claudeDuDossier || !setCell) return;
    const aAppliquer = fournisseurs.flatMap(f => f.ecarts.filter(p => p.ecart.certain).map(p => ({ f, p })));
    if (aAppliquer.length) retenir(aAppliquer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoClaude, claudeDuDossier, fournisseurs]);
  if (!fournisseurs.length) return (
    <div className="empty-state" style={{ padding: 60 }}>
      <div className="empty-title" style={{ fontSize: 18, fontWeight: 600 }}>Aucune donnée</div>
      <div className="empty-sub" style={{ marginTop: 8, color: '#6b7280' }}>Sélectionnez le dossier des offres ci-dessus puis lancez l'analyse.</div>
    </div>
  );

  const complets = fournisseurs.filter(f => !f.aTraiter.length);
  const aRelancer = fournisseurs.filter(f => f.aTraiter.length);
  const prixKo = fournisseurs.filter(f => f.prixIncomplet);
  const sansContact = fournisseurs.filter(f => !f.contact.mail && !f.contact.tel);
  const avecEcarts = fournisseurs.filter(f => f.ecarts.length);
  const nbEcarts = fournisseurs.reduce((s, f) => s + f.ecarts.length, 0);
  const tauxMoyen = fournisseurs.reduce((s, f) => s + f.taux, 0) / fournisseurs.length;
  const nbATraiter = fournisseurs.reduce((s, f) => s + f.aTraiter.length, 0);

  const ensembles = { tous: fournisseurs, complets, relancer: aRelancer, prix: prixKo, contact: sansContact, ecarts: avecEcarts };
  const visibles = ensembles[filtre]
    .filter(f => !lot || f.lotsPos.includes(lot))
    .filter(f => !recherche || f.nom.toLowerCase().includes(recherche.toLowerCase()))
    .sort((a, b) => a.taux - b.taux || a.nom.localeCompare(b.nom));
  const ouvert = visibles.find(f => f.nom === selection) || visibles[0] || null;
  const basculer = k => setFiltre(f => f === k ? 'tous' : k);
  const ouvrir = nom => { setSelection(nom); setVue('fournisseur'); setCopie(false); };

  // ── Demande de compléments ──
  const ref = [marche?.reference, marche?.nom].filter(Boolean).join(' — ') || 'la consultation';
  const objet = ouvert ? `${marche?.reference || 'Consultation'} — Demande de compléments — ${ouvert.nom}` : '';
  const courrier = ouvert ? [
    `Bonjour${ouvert.contact.prenom || ouvert.contact.nom ? ' ' + [ouvert.contact.prenom, ouvert.contact.nom].filter(Boolean).join(' ') : ''},`,
    '',
    `Dans le cadre de l'analyse de votre offre pour ${ref}, nous constatons que les éléments suivants sont manquants ou incomplets :`,
    '',
    ...ouvert.aTraiter.map(p => estLot(p.label) ? `- Bordereau de prix du lot ${p.label.replace(/\D/g, '')} : ${libelle(p).replace('Positionné — ', '')}` : `- ${nomLong(p.label)} : ${libelle(p).toLowerCase()}`),
    '',
    'Nous vous remercions de bien vouloir nous les transmettre dans les meilleurs délais.',
    '',
    'Cordialement,',
  ].join('\n') : '';
  const copier = async () => { try { await navigator.clipboard.writeText(courrier); setCopie(true); } catch { setCopie(false); } };

  const chip = actif => ({
    padding: '5px 11px', borderRadius: 999, fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit',
    border: '1px solid ' + (actif ? 'var(--orange)' : '#d1d5db'), background: actif ? 'var(--orange-soft)' : '#fff', color: actif ? 'var(--orange-h)' : '#4b5563',
  });

  const LignePiece = ({ p }) => (
    <div style={{ padding: '9px 0', borderTop: '1px solid #f3f4f6' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <Rond etat={p.etat} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13.5, fontWeight: 600, color: '#111827' }}>
            {estLot(p.label) ? p.label : nomLong(p.label)}
            {p.niveau === 'facultative' && <span style={{ fontSize: 11, fontWeight: 500, color: '#6b7280', marginLeft: 8 }}>facultative</span>}
            {p.arbitre && <span style={{ fontSize: 11, fontWeight: 600, color: '#6d28d9', marginLeft: 8 }}>corrigée d'après Claude</span>}
          </div>
          {(p.fichier || p.detail) && <div style={{ fontSize: 11.5, color: '#6b7280', overflowWrap: 'anywhere' }}>{[p.detail, p.fichier && p.fichier.split('/').pop()].filter(Boolean).join(' · ')}</div>}
        </div>
        <Pastille etat={p.etat}>{libelle(p)}</Pastille>
      </div>
      {p.ecart && (
        <div style={{ fontSize: 12, color: '#5b21b6', background: '#f5f3ff', borderRadius: 8, padding: '6px 10px', margin: '6px 0 0 32px', display: 'flex', gap: 10, alignItems: 'center' }}>
          <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
            {p.ecart.texte}{p.ecart.fichier ? ` : « ${p.ecart.fichier.split('/').pop()} »` : ''}{p.ecart.raison ? ` (${p.ecart.raison})` : ''}
          </span>
          {setCell && <button className="btn btn-sm" onClick={() => retenir([{ f: ouvert, p }])}>{p.ecart.retenir === 'x' ? 'Marquer fournie' : 'Marquer non fournie'}</button>}
        </div>
      )}
    </div>
  );

  return (
    <div className="fade-in" style={{ minWidth: 0, maxWidth: '100%' }}>
      {/* Indicateurs cliquables */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12, marginBottom: 14 }}>
        <Indicateur label="Fournisseurs" valeur={fournisseurs.length} detail={`${nbOblig} pièces obligatoires`} accent="#6366f1" actif={filtre === 'tous'} onClick={() => setFiltre('tous')} />
        <Indicateur label="Complétude moyenne" valeur={pct(tauxMoyen)} detail={<Barre taux={tauxMoyen} />} accent={couleurTaux(tauxMoyen)} />
        <Indicateur label="Dossiers complets" valeur={`${complets.length}/${fournisseurs.length}`} accent="#10b981" actif={filtre === 'complets'} onClick={() => basculer('complets')} />
        <Indicateur label="À relancer" valeur={aRelancer.length} detail={`${nbATraiter} pièce(s) à obtenir`} accent="#ef4444" actif={filtre === 'relancer'} onClick={() => basculer('relancer')} />
        <Indicateur label="Prix incomplets" valeur={prixKo.length} detail="bordereau vide ou partiel" accent="#f59e0b" actif={filtre === 'prix'} onClick={() => basculer('prix')} />
        <Indicateur label="Sans contact" valeur={sansContact.length} accent="#9ca3af" actif={filtre === 'contact'} onClick={() => basculer('contact')} />
        {claudeDuDossier && nbEcarts > 0 && <Indicateur label="Doutes de Claude" valeur={nbEcarts} detail={`${avecEcarts.length} fournisseur(s) à arbitrer`} accent="#7c3aed" actif={filtre === 'ecarts'} onClick={() => basculer('ecarts')} />}
      </div>

      {/* Récapitulatif de l'indicateur cliqué : quels fournisseurs, en une ligne chacun */}
      {filtre !== 'tous' && (() => {
        const TITRES = { complets: 'Dossiers complets', relancer: 'À relancer', prix: 'Prix incomplets', contact: 'Sans contact', ecarts: 'Doutes de Claude' };
        const liste = ensembles[filtre];
        const info = f => filtre === 'relancer' ? `${f.aTraiter.length} pièce(s) : ${f.aTraiter.slice(0, 3).map(p => estLot(p.label) ? p.label : nomLong(p.label).replace(/ \(.*\)$/, '')).join(', ')}${f.aTraiter.length > 3 ? '…' : ''}`
          : filtre === 'prix' ? f.pieces.filter(p => estLot(p.label) && p.etat !== 'ok').map(p => `${p.label} ${p.etat === 'vide' ? 'sans prix' : 'incomplet' + (fraction(p.valeur) ? ' ' + fraction(p.valeur) : '')}`).join(', ')
          : filtre === 'ecarts' ? `${f.ecarts.length} pièce(s) à arbitrer`
          : filtre === 'contact' ? 'aucun contact identifié' : pct(f.taux);
        return (
          <div style={{ background: '#fff', border: '1px solid var(--orange)', borderRadius: 12, padding: '12px 14px', marginBottom: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
              <span style={{ fontSize: 14, fontWeight: 700 }}>{TITRES[filtre]} — {liste.length} fournisseur(s)</span>
              <span style={{ fontSize: 12, color: '#6b7280' }}>Cliquez sur un nom pour ouvrir sa checklist.</span>
              <button className="btn btn-sm" style={{ marginLeft: 'auto' }} onClick={() => setFiltre('tous')}>Tout afficher ✕</button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 6 }}>
              {[...liste].sort((x, y) => x.taux - y.taux || x.nom.localeCompare(y.nom)).map(f => (
                <button key={f.nom} onClick={() => ouvrir(f.nom)} title={info(f)} style={{ display: 'flex', gap: 8, alignItems: 'center', textAlign: 'left', fontFamily: 'inherit', cursor: 'pointer', padding: '6px 10px', borderRadius: 8, border: '1px solid #e5e7eb', background: '#f9fafb', minWidth: 0 }}>
                  <span style={{ width: 8, height: 8, borderRadius: 4, flexShrink: 0, background: couleurTaux(f.taux) }} />
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <span style={{ display: 'block', fontSize: 13, fontWeight: 700, color: '#111827', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.nom}</span>
                    <span style={{ display: 'block', fontSize: 11.5, color: '#6b7280', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{info(f)}</span>
                  </span>
                </button>
              ))}
              {!liste.length && <span style={{ fontSize: 13, color: '#6b7280' }}>Aucun fournisseur dans ce cas.</span>}
            </div>
          </div>
        );
      })()}

      {/* Analyse par Claude */}
      <div style={{ background: '#f5f3ff', border: '1px solid #ddd6fe', borderRadius: 12, padding: '12px 16px', marginBottom: 14, display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{ flex: '1 1 320px', minWidth: 0 }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: '#4c1d95' }}>Contrôle par Claude</div>
          <div style={{ fontSize: 12.5, color: '#5b21b6', marginTop: 2 }}>
            {claudeEtat.encours ? claudeEtat.message
              : claudeEtat.erreur ? <span style={{ color: '#b91c1c' }}>Échec : {claudeEtat.erreur}</span>
              : claudeDuDossier ? `Analyse du ${new Date(claude.date).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}, mémorisée pour ce dossier — ${Object.keys(claude.resultats).length} fournisseur(s), ${claude.nbFichiers} fichiers. ${Object.keys(arbitrages).length} état(s) repris de Claude.${nbEcarts ? ' ' + nbEcarts + ' point(s) où Claude a un doute, à arbitrer dans les checklists.' : ''}`
              : claudeDispo === false ? "Claude Code n'est pas joignable sur ce poste (commande « claude » introuvable ou PRISM non lancé par le raccourci)."
              : 'Votre session Claude relit le dossier et contrôle la détection par mots-clés. Seuls les noms de fichiers lui sont transmis, pas leur contenu.'}
          </div>
        </div>
        {nbEcarts > 0 && setCell && !claudeEtat.encours && (
          <button className="btn btn-outline" onClick={() => { if (window.confirm(`Appliquer les ${nbEcarts} avis de Claude au tableau ? Chaque correction restera signalée « corrigée d'après Claude ».`)) retenir(avecEcarts.flatMap(f => f.ecarts.map(p => ({ f, p })))); }}>
            Appliquer les {nbEcarts} avis de Claude
          </button>
        )}
        <button className="btn btn-primary" onClick={analyserAvecClaude} disabled={!dirHandle || claudeEtat.encours || claudeDispo === false} style={{ background: '#7c3aed', borderColor: '#7c3aed' }}>
          {claudeEtat.encours ? 'Analyse en cours…' : claudeDuDossier ? "Relancer l'analyse Claude" : 'Analyser avec Claude'}
        </button>
        <label style={{ flexBasis: '100%', fontSize: 12, color: '#5b21b6', display: 'flex', gap: 6, alignItems: 'center', cursor: 'pointer' }}>
          <input type="checkbox" checked={autoClaude} onChange={e => basculerAuto(e.target.checked)} />
          Claude fait foi : lancer l'analyse à chaque nouveau dossier et appliquer son résultat sans arbitrage
        </label>
      </div>

      {/* Barre d'outils */}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
        <button style={chip(vue === 'bord')} onClick={() => setVue('bord')}>Tableau de bord</button>
        <button style={chip(vue === 'fournisseur')} onClick={() => setVue('fournisseur')}>Checklist par fournisseur</button>
        {renderTableau && <button style={chip(vue === 'tableau')} onClick={() => setVue('tableau')}>Tableau complet</button>}
        <span style={{ width: 1, height: 20, background: '#e5e7eb', margin: '0 4px' }} />
        {lots.length > 1 && vue === 'fournisseur' && <>
          <button style={chip(!lot)} onClick={() => setLot('')}>Tous les lots</button>
          {lots.map(n => <button key={n} style={chip(lot === n)} onClick={() => setLot(l => l === n ? '' : n)}>Lot {n}</button>)}
        </>}
        <button className="btn btn-outline btn-sm" style={{ marginLeft: 'auto' }} onClick={() => setReglage(v => !v)}>{reglage ? 'Fermer le réglage' : 'Pièces exigées'}</button>
      </div>

      {/* Réglage des pièces exigées */}
      {reglage && (
        <div className="card" style={{ marginBottom: 14 }}><div className="card-body">
          <div style={{ fontSize: 14, fontWeight: 700 }}>Pièces exigées pour ce marché</div>
          <div style={{ fontSize: 12.5, color: '#6b7280', margin: '4px 0 12px' }}>
            Seules les pièces obligatoires comptent dans la complétude et dans la demande de compléments. Par défaut, le socle commun des marchés Unicancer est obligatoire et le reste facultatif : ajustez selon le règlement de consultation.
          </div>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12, padding: '8px 12px', background: '#f5f3ff', borderRadius: 8 }}>
            <label className="btn btn-outline btn-sm" style={{ cursor: 'pointer' }}>
              Proposer d'après le règlement de consultation
              <input type="file" accept=".pdf,.docx" style={{ display: 'none' }} disabled={claudeDispo === false || rcEtat.endsWith('…')}
                onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; proposerDepuisRc(f); }} />
            </label>
            <span style={{ fontSize: 12, color: /^Échec/.test(rcEtat) ? '#b91c1c' : '#5b21b6', flex: 1, minWidth: 200 }}>
              {rcEtat || 'Claude lit le RC (PDF ou Word) et propose le niveau de chaque pièce. Le texte du RC lui est transmis ; aucune offre.'}
            </span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(330px, 1fr))', gap: '2px 28px' }}>
            {docLabels.filter(l => l !== 'Lots positionnés' && !estLot(l)).map(l => (
              <div key={l} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0', borderBottom: '1px solid #f3f4f6' }}>
                <span style={{ flex: 1, fontSize: 13, minWidth: 0 }}>{nomLong(l)}</span>
                <span style={{ display: 'inline-flex', border: '1px solid #d1d5db', borderRadius: 8, overflow: 'hidden', flexShrink: 0 }}>
                  {NIVEAUX.map(([k, lab]) => (
                    <button key={k} onClick={() => setNiveau(l, k)} style={{ padding: '3px 8px', fontSize: 11.5, fontFamily: 'inherit', cursor: 'pointer', border: 'none', fontWeight: niveau(l) === k ? 700 : 500, background: niveau(l) === k ? (k === 'obligatoire' ? 'var(--orange-soft)' : '#f3f4f6') : '#fff', color: niveau(l) === k ? (k === 'obligatoire' ? 'var(--orange-h)' : '#111827') : '#6b7280' }}>{lab}</button>
                  ))}
                </span>
              </div>
            ))}
          </div>
          {Object.keys(exigences).length > 0 && <button className="btn btn-sm" style={{ marginTop: 10 }} onClick={() => { setExigences({}); try { localStorage.removeItem(cleExig); } catch { /* rien */ } }}>Rétablir les valeurs par défaut</button>}
        </div></div>
      )}

      {vue === 'tableau' && renderTableau && renderTableau()}

      {/* Checklist par fournisseur : liste à gauche, détail large à droite */}
      {vue === 'fournisseur' && (
        <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          <div style={{ flex: '0 0 270px', maxWidth: '100%', background: '#fff', border: '1px solid #e5e7eb', borderRadius: 12, overflow: 'hidden' }}>
            <div style={{ padding: 10, borderBottom: '1px solid #f3f4f6' }}>
              <input value={recherche} onChange={e => setRecherche(e.target.value)} placeholder="Rechercher un fournisseur…"
                style={{ width: '100%', padding: '7px 10px', fontSize: 13, border: '1px solid #e5e7eb', borderRadius: 8 }} />
              <div style={{ fontSize: 11.5, color: '#6b7280', marginTop: 6 }}>{visibles.length} sur {fournisseurs.length} — les moins complets d'abord</div>
              {visibles.length < fournisseurs.length && (
                <button onClick={() => { setFiltre('tous'); setLot(''); setRecherche(''); }} style={{ marginTop: 6, width: '100%', padding: '5px 8px', borderRadius: 8, border: '1px solid var(--orange)', background: 'var(--orange-soft)', color: 'var(--orange-h)', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit' }}>
                  Liste filtrée — afficher les {fournisseurs.length} fournisseurs
                </button>
              )}
            </div>
            <div style={{ maxHeight: '68vh', overflowY: 'auto' }}>
              {visibles.map(f => {
                const actif = ouvert && f.nom === ouvert.nom;
                return (
                  <button key={f.nom} onClick={() => ouvrir(f.nom)} style={{
                    display: 'block', width: '100%', textAlign: 'left', fontFamily: 'inherit', cursor: 'pointer', padding: '10px 12px',
                    border: 'none', borderBottom: '1px solid #f3f4f6', borderLeft: '4px solid ' + (actif ? 'var(--orange)' : 'transparent'), background: actif ? 'var(--orange-soft)' : '#fff',
                  }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'baseline' }}>
                      <span style={{ fontSize: 13.5, fontWeight: 700, color: '#111827', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.nom}</span>
                      <span style={{ fontSize: 13, fontWeight: 700, color: couleurTaux(f.taux) }}>{pct(f.taux)}</span>
                    </div>
                    <div style={{ margin: '5px 0' }}><Barre taux={f.taux} hauteur={4} /></div>
                    <div style={{ fontSize: 11.5, color: f.aTraiter.length ? '#b91c1c' : '#047857' }}>
                      {f.aTraiter.length ? `${f.aTraiter.length} pièce(s) à obtenir` : 'Complet'}
                      {f.ecarts.length > 0 && <span style={{ color: '#6d28d9' }}> · {f.ecarts.length} écart(s) Claude</span>}
                    </div>
                  </button>
                );
              })}
              {!visibles.length && <div style={{ padding: 14, fontSize: 13, color: '#6b7280' }}>Aucun fournisseur ne correspond à ces filtres.</div>}
            </div>
          </div>

          {ouvert && (
            <div style={{ flex: '1 1 460px', minWidth: 0, background: '#fff', border: '1px solid #e5e7eb', borderRadius: 12, padding: 20 }}>
              <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                <div style={{ flex: '1 1 240px', minWidth: 0 }}>
                  <div style={{ fontSize: 20, fontWeight: 700, color: '#111827' }}>{ouvert.nom}</div>
                  {ouvert.nonConforme && <div style={{ fontSize: 12, fontWeight: 600, color: '#b91c1c', marginTop: 2 }}>Dossier marqué « non conforme » par l'acheteur (nom du dossier)</div>}
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
                    {ouvert.lotsPos.map(n => <Pastille key={n} etat={ouvert.lotEtat[n]}>Lot {n} — {libelle({ label: 'Lot ' + n, etat: ouvert.lotEtat[n], valeur: '' }).replace('Positionné — ', '')}</Pastille>)}
                    {!ouvert.lotsPos.length && <span style={{ fontSize: 12.5, color: '#6b7280' }}>Aucun lot détecté pour ce fournisseur</span>}
                  </div>
                </div>
                <div style={{ flex: '0 0 190px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: '#6b7280' }}><span>Pièces obligatoires</span><strong style={{ color: couleurTaux(ouvert.taux), fontSize: 15 }}>{pct(ouvert.taux)}</strong></div>
                  <Barre taux={ouvert.taux} hauteur={8} />
                </div>
                <div style={{ flex: '1 1 220px', minWidth: 0, fontSize: 12.5, padding: '8px 10px', background: '#f9fafb', borderRadius: 8 }}>
                  {ouvert.contact.mail || ouvert.contact.tel ? <>
                    <div style={{ fontWeight: 600 }}>{[ouvert.contact.prenom, ouvert.contact.nom].filter(Boolean).join(' ') || 'Contact'}{ouvert.contact.fonction ? ' — ' + ouvert.contact.fonction : ''}</div>
                    {ouvert.contact.mail && <div style={{ overflowWrap: 'anywhere' }}><a href={'mailto:' + ouvert.contact.mail}>{ouvert.contact.mail}</a></div>}
                    {ouvert.contact.tel && <div><a href={'tel:' + String(ouvert.contact.tel).replace(/\s/g, '')}>{ouvert.contact.tel}</a></div>}
                  </> : <span style={{ color: '#6b7280' }}>Aucun contact identifié dans le dossier.</span>}
                </div>
              </div>

              {ouvert.remarques.length > 0 && (
                <div style={{ fontSize: 12.5, marginTop: 14, padding: '8px 12px', background: '#f5f3ff', borderRadius: 8, color: '#4c1d95' }}>
                  <div style={{ fontWeight: 700, marginBottom: 2 }}>Remarques de Claude</div>
                  {ouvert.remarques.map((r, i) => <div key={i}>• {r}</div>)}
                </div>
              )}
              {ouvert.ecarts.length > 1 && setCell && (
                <div style={{ marginTop: 10 }}>
                  <button className="btn btn-sm" onClick={() => retenir(ouvert.ecarts.map(p => ({ f: ouvert, p })))}>Appliquer les {ouvert.ecarts.length} avis de Claude pour {ouvert.nom}</button>
                </div>
              )}
              {claude && !ouvert.analyseClaude && <div style={{ fontSize: 12, color: '#6b7280', marginTop: 10 }}>Ce fournisseur n'a pas été retrouvé dans l'analyse de Claude.</div>}

              {FAMILLES.filter(fa => ouvert.parFamille[fa.key]).map(fa => {
                const c = ouvert.parFamille[fa.key];
                const oblig = c.pieces.filter(p => p.niveau === 'obligatoire');
                return (
                  <div key={fa.key} style={{ marginTop: 18 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 2 }}>
                      <span style={{ fontSize: 12, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em', color: '#6b7280' }}>{fa.label}</span>
                      {oblig.length > 0 && <span style={{ fontSize: 12, fontWeight: 700, color: couleurTaux(c.taux) }}>{oblig.filter(p => p.etat === 'ok').length}/{oblig.length} obligatoires</span>}
                    </div>
                    {c.pieces.filter(p => !masquee(p)).sort((a, b) => (a.niveau === 'obligatoire' ? 0 : 1) - (b.niveau === 'obligatoire' ? 0 : 1)).map(p => <LignePiece key={p.label} p={p} />)}
                    {c.pieces.some(masquee) && (
                      <div style={{ fontSize: 12, color: '#6b7280', padding: '8px 0 0 32px', borderTop: '1px solid #f3f4f6' }}>
                        Facultatives non fournies : {c.pieces.filter(masquee).map(p => nomLong(p.label)).join(', ')}
                      </div>
                    )}
                  </div>
                );
              })}

              <div style={{ marginTop: 20, paddingTop: 14, borderTop: '1px solid #e5e7eb' }}>
                {ouvert.aTraiter.length > 0 ? <>
                  <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 6 }}>Demande de compléments — {ouvert.aTraiter.length} pièce(s)</div>
                  <textarea readOnly value={courrier} rows={Math.min(14, 8 + ouvert.aTraiter.length)} style={{ width: '100%', fontSize: 12.5, fontFamily: 'inherit', padding: 10, borderRadius: 8, border: '1px solid #e5e7eb', resize: 'vertical' }} />
                  <div style={{ display: 'flex', gap: 8, marginTop: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <button className="btn btn-primary btn-sm" onClick={copier}>{copie ? 'Copié' : 'Copier le texte'}</button>
                    {ouvert.contact.mail && <a className="btn btn-outline btn-sm" href={`mailto:${ouvert.contact.mail}?subject=${encodeURIComponent(objet)}&body=${encodeURIComponent(courrier)}`}>Ouvrir dans Outlook</a>}
                    <span style={{ fontSize: 11.5, color: '#6b7280' }}>À relire avant envoi, au regard du règlement de consultation.</span>
                  </div>
                </> : <div style={{ fontSize: 13, color: '#047857', fontWeight: 600 }}>Toutes les pièces obligatoires sont fournies.</div>}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Tableau de bord interactif */}
      {vue === 'bord' && <TableauDeBordPieces fournisseurs={ensembles[filtre]} lots={lots} familles={FAMILLES} onOuvrir={ouvrir} />}
    </div>
  );
}
