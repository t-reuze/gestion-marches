import { useState, useRef, useEffect } from 'react';
import { ASPECTS, labelAspect, aspectDeFeuille, parserPonderationsRc, ponderationDuLot, chargerPonderation, enregistrerPonderation, notesPonderees } from '../../utils/ponderation';
import { extractTextFromFile } from '../../utils/analysePipeline/pdfContact.js';
import { useParams, useNavigate } from 'react-router-dom';
import * as XLSX from 'xlsx';
import jsPDF from 'jspdf';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip as RechartsTooltip, ResponsiveContainer, Cell, Legend as RechartsLegend } from 'recharts';

import Layout from '../../components/Layout';
import { marches } from '../../data/mockData';
import { useNotation } from '../../context/NotationContext';
import MarcheNavTabs from '../../components/MarcheNavTabs';
import WorkflowStepToggle from '../../components/WorkflowStepToggle';
import SmartExcelImport from './SmartExcelImport';

const VENDOR_COLORS = ['#B91C1C','#1A6B3A','#7C3AED','#1A4FA8','#0F7285','#9D3FAF'];
const MEDALS = ['1er','2e','3e','4e','5e','6e'];

function noteColor(n) {
  if (n >= 4.25) return '#10B981';
  if (n >= 3.5)  return '#F59E0B';
  return '#EF4444';
}

function parseExcel(wb, fileName) {
  const sheetName = wb.SheetNames[0];
  const ws = wb.Sheets[sheetName];
  const raw = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
  const hdrRow = raw[3] || [];
  const vendorCols = [3,4,5,6,7,8];
  const noteCols  = [9,10,11,12,13,14];
  const vendors = vendorCols.map((ci, vi) => {
    const h = String(hdrRow[ci] || '').trim();
    const parts = h.split('\n').map(s => s.trim()).filter(Boolean);
    return {
      idx: vi, colResp: ci, colNote: noteCols[vi],
      name: parts[0] || ('F' + (vi+1)),
      label: parts[0] || ('F' + (vi+1)),
      color: VENDOR_COLORS[vi] || '#64748B',
      initials: (parts[0] || '?').split(/[\s(]/)[0].substring(0,2).toUpperCase(),
    };
  });
  const questions = [];
  let currentTheme = '';
  for (let ri = 4; ri < raw.length; ri++) {
    const row = raw[ri];
    if (!row || !String(row[1] || '').trim()) break;
    const question = String(row[1]).trim();
    const colA = String(row[0] || '').trim();
    // Détection ligne « section » : pas de N° numérique + aucune réponse fournisseur → c'est une catégorie
    const hasAnyResponse = vendorCols.some(ci => String(row[ci] || '').trim());
    const isNumeric = /^\d+$/.test(colA);
    if (!hasAnyResponse && !isNumeric) {
      currentTheme = question.replace(/^[─—\-–\s]+|[─—\-–\s]+$/g, '').trim();
      continue;
    }
    const num = row[0] || (questions.length + 1);
    const methode = String(row[2] || '').trim();
    const answers = {}, notes = {}, comments = {};
    vendors.forEach(v => {
      answers[v.name] = String(row[v.colResp] || '—').trim() || '—';
      const rn = row[v.colNote];
      notes[v.name] = (rn !== '' && rn != null) ? (parseFloat(rn) || null) : null;
      comments[v.name] = '';
    });
    questions.push({ num, question, methode, theme: currentTheme, answers, notes, comments, skipped: {}, xlsxRowIdx: ri });
  }
  if (!questions.length) throw new Error('Aucune question trouvée (lignes 5+ colonne B)');
  return { fileName, sheetName, vendors, questions };
}

export default function Notation() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { getSession, setSession, clearSession, getHistory } = useNotation();
  const marche = marches.find(m => m.id === id);
  const session = getSession(id);

  const [activeQ, setActiveQ] = useState(0);
  const [selectedLot, setSelectedLot] = useState(null);
  // Critères pondérés du règlement de consultation, par groupe de lots (mémorisés par marché)
  const [pond, setPond] = useState(() => chargerPonderation(id));
  const [pondEtat, setPondEtat] = useState('');
  const majPond = p => { setPond(p); enregistrerPonderation(id, p); };
  async function importerRc(file) {
    if (!file) return;
    setPondEtat('Lecture du règlement de consultation…');
    try {
      const groupes = parserPonderationsRc(await extractTextFromFile(file));
      if (!groupes.length) { setPondEtat("Aucun tableau de pondération reconnu dans ce fichier (attendu : « Lot(s) : … » suivi des aspects et de leur pourcentage). Saisissez les pondérations à la main."); return; }
      majPond({ ...pond, groupes, source: file.name });
      setPondEtat(`${groupes.length} groupe(s) de lots lus dans « ${file.name} ».`);
    } catch (e) { setPondEtat('Lecture impossible : ' + (e?.message || e)); }
  }
  const [tab, setTab] = useState('notation');
  const [exporting, setExporting] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const origBin = useRef(null);

  function handleSmartImport({ wb, fileName, buf }) {
    try {
      const data = parseExcel(wb, fileName);
      origBin.current = buf.slice(0);
      try {
        const saved = JSON.parse(localStorage.getItem('gm-notation-' + id) || 'null');
        if (saved?.fileName === fileName) {
          data.questions.forEach(q => {
            if (saved.notes?.[q.xlsxRowIdx]) {
              data.vendors.forEach(v => {
                const n = saved.notes[q.xlsxRowIdx][v.name];
                if (n !== undefined) q.notes[v.name] = n;
              });
            }
            if (saved.skipped?.[q.xlsxRowIdx]) {
              data.vendors.forEach(v => {
                if (saved.skipped[q.xlsxRowIdx]?.[v.name]) q.skipped[v.name] = true;
              });
            }
          });
        }
      } catch(_) {}
      setSession(id, data);
      setActiveQ(0);
      setTab('notation');
    } catch(_) {}
  }

  function persist(data) {
    try {
      const notes = {}, skipped = {};
      data.questions.forEach(q => {
        notes[q.xlsxRowIdx] = q.notes;
        const sk = {};
        data.vendors.forEach(v => { if (q.skipped[v.name]) sk[v.name] = true; });
        if (Object.keys(sk).length) skipped[q.xlsxRowIdx] = sk;
      });
      localStorage.setItem('gm-notation-' + id, JSON.stringify({ fileName: data.fileName, notes, skipped }));
    } catch(_) {}
  }

  function setNote(qIdx, vName, val) {
    if (!session) return;
    const qs = session.questions.map((q, i) =>
      i === qIdx ? { ...q, notes: { ...q.notes, [vName]: parseFloat(val) } } : q
    );
    const ns = { ...session, questions: qs };
    setSession(id, ns); persist(ns);
  }

  function setComment(qIdx, vName, txt) {
    if (!session) return;
    const qs = session.questions.map((q, i) =>
      i === qIdx ? { ...q, comments: { ...q.comments, [vName]: txt } } : q
    );
    const ns = { ...session, questions: qs };
    setSession(id, ns); persist(ns);
  }

  function toggleSkip(qIdx, vName) {
    if (!session) return;
    const qs = session.questions.map((q, i) =>
      i === qIdx ? { ...q, skipped: { ...q.skipped, [vName]: !q.skipped[vName] } } : q
    );
    const ns = { ...session, questions: qs };
    setSession(id, ns); persist(ns);
  }

  function avg(v) {
    if (!session) return null;
    const vals = session.questions
      .filter(q => !q.skipped[v.name])
      .map(q => q.notes[v.name])
      .filter(n => n !== null && n !== undefined && !isNaN(n));
    return vals.length ? vals.reduce((a,b) => a+b, 0) / vals.length : null;
  }

  function doExport() {
    if (!session || !origBin.current) return;
    setExporting(true);
    try {
      const { vendors, questions, sheetName } = session;
      const wb = XLSX.read(new Uint8Array(origBin.current), { type: 'array' });
      const ws = wb.Sheets[sheetName];
      questions.forEach(q => {
        vendors.forEach(v => {
          if (q.skipped[v.name]) return;
          const note = q.notes[v.name];
          if (note !== null && note !== undefined && !isNaN(note)) {
            ws[XLSX.utils.encode_cell({ r: q.xlsxRowIdx, c: v.colNote })] = { v: note, t: 'n' };
          }
        });
      });
      vendors.forEach(v => {
        const a = avg(v);
        if (a !== null) ws[XLSX.utils.encode_cell({ r: 2, c: v.colNote })] = { v: +a.toFixed(3), t: 'n' };
      });
      const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
      const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'sortie_' + session.fileName;
      a.click();
    } catch(err) { alert('Erreur export : ' + err.message); }
    setExporting(false);
  }

  function doExportPdf() {
    if (!session) return;
    const { vendors, questions } = session;
    const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
    const pageW = doc.internal.pageSize.getWidth();
    const pageH = doc.internal.pageSize.getHeight();
    const margin = 14;
    let y = margin;

    function checkPage(needed) {
      if (y + needed > pageH - margin) { doc.addPage(); y = margin; }
    }

    // Header background
    doc.setFillColor(37, 99, 235); // blue
    doc.rect(0, 0, pageW, 22, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(16);
    doc.setFont(undefined, 'bold');
    doc.text('Rapport de notation - ' + (marche.nom || marche.reference), margin, 14);
    doc.setFontSize(9);
    doc.setFont(undefined, 'normal');
    doc.text('Export du ' + new Date().toLocaleDateString('fr-FR', { day: '2-digit', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }), pageW - margin, 14, { align: 'right' });
    doc.setTextColor(0, 0, 0);
    y = 30;

    // Ranking table
    const ranking = [...vendors].map(v => ({ ...v, avgScore: avg(v) })).sort((a, b) => (b.avgScore || 0) - (a.avgScore || 0));
    doc.setFontSize(13);
    doc.setFont(undefined, 'bold');
    doc.text('Classement general', margin, y);
    y += 8;

    const rankColW = [12, 70, 30];
    const rankHeaders = ['#', 'Fournisseur', 'Moyenne'];
    // Header row
    doc.setFillColor(37, 99, 235);
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(9);
    doc.setFont(undefined, 'bold');
    doc.rect(margin, y - 4, rankColW.reduce((a, b) => a + b, 0), 7, 'F');
    let rx = margin + 2;
    rankHeaders.forEach((h, i) => { doc.text(h, rx, y); rx += rankColW[i]; });
    y += 6;
    doc.setTextColor(0, 0, 0);
    doc.setFont(undefined, 'normal');

    const medals = ['\u{1F947}', '\u{1F948}', '\u{1F949}'];
    ranking.forEach((v, i) => {
      checkPage(7);
      if (i % 2 === 0) {
        doc.setFillColor(241, 245, 249);
        doc.rect(margin, y - 4, rankColW.reduce((a, b) => a + b, 0), 7, 'F');
      }
      rx = margin + 2;
      const medal = i < 3 ? (i + 1) + 'er' : (i + 1) + 'e';
      doc.text(medal, rx, y); rx += rankColW[0];
      doc.text(v.label.split('(')[0].trim(), rx, y); rx += rankColW[1];
      doc.text(v.avgScore !== null && v.avgScore !== undefined ? v.avgScore.toFixed(3) + ' /5' : '--', rx, y);
      y += 7;
    });
    y += 6;

    // Group questions by category
    const categories = new Map();
    questions.forEach((q, idx) => {
      const cat = (q.theme || q.categorie || '').trim() || 'Sans categorie';
      if (!categories.has(cat)) categories.set(cat, []);
      categories.get(cat).push({ ...q, _idx: idx });
    });

    doc.setFontSize(13);
    doc.setFont(undefined, 'bold');
    checkPage(12);
    doc.text('Detail par critere', margin, y);
    y += 8;

    const vendorNames = vendors.map(v => v.label.split('(')[0].trim());
    const vColW = Math.min(28, (pageW - margin * 2 - 12 - 80) / vendors.length);

    for (const [catName, catQuestions] of categories) {
      checkPage(20);
      doc.setFontSize(10);
      doc.setFont(undefined, 'bold');
      doc.setTextColor(37, 99, 235);
      doc.text(catName, margin, y);
      doc.setTextColor(0, 0, 0);
      y += 6;

      // Table header
      doc.setFillColor(37, 99, 235);
      doc.setTextColor(255, 255, 255);
      doc.setFontSize(8);
      doc.setFont(undefined, 'bold');
      const tableW = 12 + 80 + vColW * vendors.length;
      doc.rect(margin, y - 4, tableW, 6, 'F');
      let hx = margin + 2;
      doc.text('#', hx, y); hx += 12;
      doc.text('Critere', hx, y); hx += 80;
      vendorNames.forEach((vn, vi) => {
        const shortName = vn.length > 12 ? vn.substring(0, 10) + '..' : vn;
        doc.text(shortName, hx, y);
        hx += vColW;
      });
      y += 5;
      doc.setTextColor(0, 0, 0);
      doc.setFont(undefined, 'normal');

      catQuestions.forEach((q, ri) => {
        checkPage(7);
        if (ri % 2 === 0) {
          doc.setFillColor(248, 250, 252);
          doc.rect(margin, y - 4, tableW, 6, 'F');
        }
        let cx = margin + 2;
        doc.setFontSize(7);
        doc.text(String(q.num || ri + 1), cx, y); cx += 12;
        const label = q.question.length > 50 ? q.question.substring(0, 48) + '..' : q.question;
        doc.text(label, cx, y); cx += 80;
        vendors.forEach(v => {
          const n = q.notes[v.name];
          const isSkip = !!q.skipped[v.name];
          if (isSkip) {
            doc.setTextColor(148, 163, 184);
            doc.text('N/N', cx, y);
          } else if (n !== null && n !== undefined && !isNaN(n)) {
            if (n >= 4.25) doc.setTextColor(16, 185, 129);
            else if (n >= 3.5) doc.setTextColor(245, 158, 11);
            else doc.setTextColor(239, 68, 68);
            doc.text(n.toFixed(2), cx, y);
          } else {
            doc.setTextColor(148, 163, 184);
            doc.text('--', cx, y);
          }
          doc.setTextColor(0, 0, 0);
          cx += vColW;
        });
        y += 6;
      });
      y += 4;
    }

    // Comments section
    const hasComments = questions.some(q => vendors.some(v => (q.comments[v.name] || '').trim()));
    if (hasComments) {
      checkPage(14);
      doc.setFontSize(13);
      doc.setFont(undefined, 'bold');
      doc.text('Commentaires', margin, y);
      y += 8;
      doc.setFontSize(8);
      doc.setFont(undefined, 'normal');
      questions.forEach(q => {
        vendors.forEach(v => {
          const c = (q.comments[v.name] || '').trim();
          if (!c) return;
          checkPage(10);
          doc.setFont(undefined, 'bold');
          doc.text('Q' + q.num + ' - ' + v.label.split('(')[0].trim() + ' : ', margin, y);
          doc.setFont(undefined, 'normal');
          const lines = doc.splitTextToSize(c, pageW - margin * 2 - 40);
          doc.text(lines, margin + 40, y);
          y += Math.max(5, lines.length * 4);
        });
      });
    }

    doc.save('rapport_notation_' + (marche.reference || 'export') + '.pdf');
  }


  if (!marche) return (
    <Layout title="Marché introuvable">
      <div className="empty-state"><div className="empty-title">Marché introuvable</div></div>
    </Layout>
  );

  const title = marche.reference + ' — ' + marche.nom;

  if (!session) {
    return (
      <Layout title={title} sub="— Notation des offres">
        <MarcheNavTabs />
        <SmartExcelImport onImport={handleSmartImport} marcheReference={marche.reference} />
      </Layout>
    );
  }

  const { vendors, questions } = session;
  // Lots disponibles dans la session (depuis q.lotNum)
  const availableLots = Array.from(new Set(questions.map(q => q.lotNum).filter(n => n != null))).sort((a, b) => a - b);
  // Indices des questions visibles (filtre par lot sélectionné)
  // La notation se fait lot par lot : par défaut le premier lot, jamais tous les lots mélangés
  // (un marché de 13 lots compte plusieurs milliers de questions). « Tous » reste possible à la demande.
  const lotActif = selectedLot === 'tous' ? null : (availableLots.includes(selectedLot) ? selectedLot : (availableLots.length > 1 ? availableLots[0] : null));
  const visibleIdx = lotActif == null
    ? questions.map((_, i) => i)
    : questions.map((q, i) => q.lotNum === lotActif ? i : -1).filter(i => i >= 0);
  // Seules les offres positionnées sur le lot affiché apparaissent dans les bandeaux
  const vendorsLot = lotActif == null ? vendors : vendors.filter(v => questions.some(qq => qq.lotNum === lotActif && !qq.skipped[v.name]));
  const nbParLot = n => questions.filter(qq => qq.lotNum === n).length;
  const safeVisible = visibleIdx.length ? visibleIdx : questions.map((_, i) => i);
  const localPos = Math.max(0, Math.min(activeQ, safeVisible.length - 1));
  const qi = safeVisible[localPos];
  const q = questions[qi];
  const totalNoted = questions.filter(qq =>
    vendors.every(v => qq.skipped[v.name] || (qq.notes[v.name] !== null && !isNaN(qq.notes[v.name])))
  ).length;
  const ranking = [...vendors].map(v => ({ ...v, avgScore: avg(v) })).sort((a,b) => (b.avgScore||0) - (a.avgScore||0));

  return (
    <Layout
      title={title}
      sub="— Notation des offres"
      actions={
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            {lotActif != null
              ? `Lot ${lotActif} : ${visibleIdx.filter(i => vendorsLot.every(v => questions[i].skipped[v.name] || (questions[i].notes[v.name] !== null && !isNaN(questions[i].notes[v.name])))).length}/${visibleIdx.length} critères notés`
              : `${totalNoted}/${questions.length} critères notés`}
          </span>
          <button className="btn btn-success btn-sm" onClick={doExport} disabled={exporting || !origBin.current}>
            &#x2B07; Exporter XLSX
          </button>
          <button className="btn btn-primary btn-sm" onClick={doExportPdf} style={{ background:'#dc2626', borderColor:'#dc2626' }}>
            &#x1F4C4; Exporter PDF
          </button>
          <button
            className={'btn btn-sm ' + (showHistory ? 'btn-primary' : 'btn-outline')}
            onClick={() => setShowHistory(h => !h)}
            style={{ fontSize: 11 }}
          >
            &#x1F4DC; Historique
          </button>
          <button
            className="btn btn-outline btn-sm"
            onClick={() => { if (window.confirm('Supprimer la session de notation pour ' + marche.reference + ' ?')) { clearSession(id); origBin.current = null; } }}
          >
            Réinitialiser
          </button>
        </div>
      }
    >
      <MarcheNavTabs />
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
        <WorkflowStepToggle marcheId={id} stepKey="notation" />
      </div>
      <div className="notation-summary-bar">
        {vendorsLot.map(v => {
          const a = avg(v);
          return (
            <div key={v.name} className="notation-vendor-chip">
              <div style={{ width: 10, height: 10, borderRadius: '50%', background: v.color, flexShrink: 0 }}></div>
              <span style={{ fontWeight: 700, color: v.color }}>{v.label.split('(')[0].trim()}</span>
              <span style={{ fontWeight: 700, color: a !== null ? noteColor(a) : 'var(--text-muted)' }}>
                {a !== null ? a.toFixed(2) : '—'}
              </span>
            </div>
          );
        })}
      </div>

      <div className="tabs">
        <div className={'tab' + (tab === 'notation' ? ' active' : '')} onClick={() => setTab('notation')}>Notation</div>
        <div className={'tab' + (tab === 'synthese' ? ' active' : '')} onClick={() => setTab('synthese')}>Synthèse</div>
      </div>

      {tab === 'notation' && (
        <div className="fade-in">
          {availableLots.length > 0 && (
            <div style={{ display: 'flex', gap: 8, marginBottom: 12, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, color: 'var(--text-muted)', fontWeight: 600 }}>Lot à noter :</span>
              {availableLots.map(lot => (
                <button
                  key={lot}
                  className={'btn btn-sm ' + (lotActif === lot ? 'btn-primary' : 'btn-outline')}
                  onClick={() => { setSelectedLot(lot); setActiveQ(0); }}
                  title={`${nbParLot(lot)} questions`}
                >{lot ? `Lot ${lot}` : 'Sans lot'} <span style={{ opacity: .7, fontWeight: 500 }}>({nbParLot(lot)})</span></button>
              ))}
              {availableLots.length > 1 && (
                <button
                  className={'btn btn-sm ' + (lotActif == null ? 'btn-primary' : 'btn-outline')}
                  onClick={() => { setSelectedLot('tous'); setActiveQ(0); }}
                  title="Tous les lots à la suite — déconseillé sur un marché à nombreux lots"
                >Tous ({questions.length})</button>
              )}
            </div>
          )}
          <div className="fq-nav-controls">
            <button className="btn btn-outline btn-sm" onClick={() => setActiveQ(p => Math.max(0, p-1))} disabled={localPos === 0}>&#x2190; Précédent</button>
            <div className="fq-progress">
              <div style={{ marginBottom: 6 }}>Question {localPos+1} / {safeVisible.length}</div>
              <div className="fq-progress-dots" style={{ display: 'flex', flexWrap: 'wrap', gap: 14, alignItems: 'flex-start' }}>
                {(() => {
                  // Regroupe les indices visibles par theme/categorie
                  const groups = [];
                  safeVisible.forEach((origIdx, i) => {
                    const t = (questions[origIdx].theme || 'Autres').trim() || 'Autres';
                    const last = groups[groups.length - 1];
                    if (last && last.theme === t) last.items.push({ origIdx, i });
                    else groups.push({ theme: t, items: [{ origIdx, i }] });
                  });
                  return groups.map((g, gi) => {
                    const groupDone = g.items.every(({ origIdx }) => {
                      const qq = questions[origIdx];
                      const lotV = qq.lotVendors ? vendors.filter(v => qq.lotVendors.includes(v.name)) : vendors;
                      return lotV.every(v => qq.skipped[v.name] || (qq.notes[v.name] !== null && !isNaN(qq.notes[v.name])));
                    });
                    const groupHasActive = g.items.some(({ i }) => i === localPos);
                    return (
                      <div key={gi} style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '6px 8px 4px', border: '1px solid', borderColor: groupHasActive ? 'var(--blue)' : 'var(--border)', borderRadius: 8, background: groupHasActive ? 'rgba(59,130,246,.04)' : 'transparent' }}>
                        <button
                          onClick={() => setActiveQ(g.items[0].i)}
                          title={'Aller à la première question de « ' + g.theme + ' »'}
                          style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, fontSize: 10, fontWeight: 700, letterSpacing: '.04em', textTransform: 'uppercase', color: groupDone ? 'var(--green)' : groupHasActive ? 'var(--blue)' : 'var(--text-muted)', textAlign: 'left', maxWidth: 280, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                        >
                          {groupDone ? '✓ ' : ''}{g.theme} <span style={{ color: 'var(--text-muted)', fontWeight: 500 }}>({g.items.length})</span>
                        </button>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                          {g.items.map(({ origIdx, i }) => {
                            const qq = questions[origIdx];
                            const lotV = qq.lotVendors ? vendors.filter(v => qq.lotVendors.includes(v.name)) : vendors;
                            const done = lotV.every(v => qq.skipped[v.name] || (qq.notes[v.name] !== null && !isNaN(qq.notes[v.name])));
                            return (
                              <div
                                key={origIdx} className="fq-dot" onClick={() => setActiveQ(i)}
                                style={{ background: i === localPos ? 'var(--blue)' : done ? 'var(--green)' : 'var(--border)', color: (i === localPos || done) ? '#fff' : 'var(--text-muted)' }}
                                title={g.theme + ' · Question ' + (i+1)}
                              >{i+1}</div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  });
                })()}
              </div>
            </div>
            <button className="btn btn-primary btn-sm" onClick={() => setActiveQ(p => Math.min(safeVisible.length-1, p+1))} disabled={localPos === safeVisible.length-1}>Suivant &#x2192;</button>
          </div>

          <div className="fq-card">
            <div className="fq-header">
              <div className="fq-header-num">{q.num}</div>
              <div className="fq-header-text">
                {q.theme && (
                  <div style={{ display: 'inline-block', background: 'rgba(234,86,13,.1)', color: 'var(--orange, #ea560d)', fontSize: 10, fontWeight: 700, letterSpacing: '.06em', textTransform: 'uppercase', padding: '3px 9px', borderRadius: 999, marginBottom: 6, marginRight: 6 }}>
                    {q.theme}
                  </div>
                )}
                {(() => {
                  const asp = aspectDeFeuille(q.chapitre || '');
                  const g = ponderationDuLot(pond.groupes, q.lotNum);
                  const c = asp && g ? g.criteres.find(x => x.cle === asp) : null;
                  if (!q.chapitre) return null;
                  return (
                    <div style={{ display: 'inline-block', background: asp ? '#111827' : '#e5e7eb', color: asp ? '#fff' : '#4b5563', fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 4, marginBottom: 4, marginRight: 6 }}
                      title={asp ? `Cette question compte dans « ${labelAspect(asp)} »` : "La feuille « Généralités » identifie l'offre : elle n'entre pas dans la note"}>
                      {asp ? labelAspect(asp) + (c ? ` — ${c.poids} % de la note` : '') : 'Information, hors note'}
                    </div>
                  );
                })()}
                {q.lotLabel && (
                  <div style={{ display: 'inline-block', background: 'var(--blue)', color: '#fff', fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 4, marginBottom: 4 }}>
                    {q.lotLabel}
                  </div>
                )}
                <div className="fq-header-q">{q.question}</div>
                {q.methode && q.methode !== '—' && <div className="fq-header-m">Méthodologie : {q.methode}</div>}
              </div>
            </div>
            <div className="fq-body">
              <div className="table-container" style={{ border: 'none' }}>
                <table>
                  <thead>
                    <tr>
                      <th>Fournisseur</th>
                      <th style={{ textAlign: 'left' }}>Réponse</th>
                      <th>Note /5</th>
                      <th style={{ minWidth: 160 }}>Commentaire</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(q.lotVendors ? vendors.filter(v => q.lotVendors.includes(v.name)) : vendors).map((v) => {
                      const ans = q.answers[v.name] || '—';
                      const note = q.notes[v.name];
                      const hasNote = note !== null && note !== undefined && !isNaN(note);
                      const noteVal = hasNote ? note : 3;
                      const comment = q.comments[v.name] || '';
                      const isSkipped = !!q.skipped[v.name];
                      return (
                        <tr key={v.name} style={isSkipped ? { opacity: .55, background: 'repeating-linear-gradient(135deg,transparent,transparent 4px,rgba(0,0,0,.02) 4px,rgba(0,0,0,.02) 8px)' } : {}}>
                          <td style={{ textAlign: 'center', verticalAlign: 'middle' }}>
                            <div className="vendor-pill" style={{ background: v.color }}>{v.initials}</div>
                            <div style={{ fontSize: 9, color: v.color, fontWeight: 700, marginTop: 3 }}>{v.label.split('(')[0].trim()}</div>
                          </td>
                          <td>
                            <div className="fq-ans" title={ans}>{ans.length > 150 ? ans.substring(0,150) + '…' : ans}</div>
                          </td>
                          <td className="fq-note-cell">
                            <button className={'skip-btn' + (isSkipped ? ' active' : '')} onClick={() => toggleSkip(qi, v.name)}>
                              {isSkipped ? '↩ Réactiver' : '— Non noté'}
                            </button>
                            {isSkipped
                              ? <div className="fq-score-disp" style={{ color: 'var(--text-muted)', marginTop: 4 }}>N/N</div>
                              : <>
                                  <div className="fq-score-disp" style={{ color: hasNote ? noteColor(noteVal) : 'var(--text-muted)' }}>
                                    {hasNote ? noteVal.toFixed(2) : '—'}
                                  </div>
                                  <input
                                    type="range" className="fq-slider" min="0" max="5" step="0.25"
                                    value={noteVal} style={{ accentColor: v.color }}
                                    onChange={e => setNote(qi, v.name, parseFloat(e.target.value))}
                                  />
                                  <div className="fq-stars">
                                    {[1,2,3,4,5].map(n => (
                                      <span key={n} className={'fq-star' + (hasNote && noteVal >= n ? ' on' : '')} onClick={() => setNote(qi, v.name, n)}>&#x2605;</span>
                                    ))}
                                  </div>
                                </>
                            }
                          </td>
                          <td style={{ verticalAlign: 'top', padding: 10 }}>
                            <textarea className="fq-comment" placeholder="Commentaire…" value={comment} onChange={e => setComment(qi, v.name, e.target.value)} />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          <div className="fq-nav-controls" style={{ marginTop: 12 }}>
            <button className="btn btn-outline btn-sm" onClick={() => setActiveQ(p => Math.max(0, p-1))} disabled={localPos === 0}>&#x2190; Précédent</button>
            <div style={{ fontSize: 11 }}>
              {vendorsLot.map(v => {
                const a = avg(v);
                return (
                  <span key={v.name} style={{ margin: '0 6px', color: v.color, fontWeight: 700 }}>
                    {v.initials}: <span style={{ color: a !== null ? noteColor(a) : 'var(--text-muted)' }}>{a !== null ? a.toFixed(2) : '—'}</span>
                  </span>
                );
              })}
            </div>
            <button className="btn btn-primary btn-sm" onClick={() => setActiveQ(p => Math.min(safeVisible.length-1, p+1))} disabled={localPos === safeVisible.length-1}>Suivant &#x2192;</button>
          </div>
        </div>
      )}

      {tab === 'synthese' && (
        <div className="fade-in">
          {ranking[0]?.avgScore !== null && ranking[0]?.avgScore !== undefined && (
            <div className="info-box green" style={{ marginBottom: 16 }}>
              <strong>Meilleure offre provisoire — {ranking[0].label.split('(')[0].trim()}</strong>
              <span style={{ marginLeft: 8, fontWeight: 700 }}>
                {ranking[0].avgScore?.toFixed(3)} / 5
              </span>
            </div>
          )}
          {/* Note pondérée par lot, selon les critères du règlement de consultation */}
          <div className="card" style={{ marginBottom: 20 }}>
            <div className="card-header" style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <span className="card-title">Note pondérée — critères du règlement de consultation</span>
              <label className="btn btn-outline btn-sm" style={{ marginLeft: 'auto', cursor: 'pointer' }}>
                {pond.groupes.length ? 'Relire le règlement de consultation' : 'Lire les pondérations dans le règlement de consultation'}
                <input type="file" accept=".docx,.pdf" style={{ display: 'none' }} onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; importerRc(f); }} />
              </label>
            </div>
            <div className="card-body">
              {pondEtat && <div style={{ fontSize: 12.5, color: /impossible|Aucun/.test(pondEtat) ? '#b45309' : '#047857', marginBottom: 10 }}>{pondEtat}</div>}
              {availableLots.length > 0 && (
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
                  <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-muted)' }}>Lot :</span>
                  {availableLots.map(lot => (
                    <button key={lot} className={'btn btn-sm ' + (lotActif === lot ? 'btn-primary' : 'btn-outline')} onClick={() => { setSelectedLot(lot); setActiveQ(0); }}>{lot ? `Lot ${lot}` : 'Sans lot'}</button>
                  ))}
                </div>
              )}
              {(() => {
                if (lotActif == null) return <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>Choisissez un lot : la pondération est définie lot par lot.</div>;
                const groupe = ponderationDuLot(pond.groupes, lotActif);
                if (!groupe) return (
                  <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                    {pond.groupes.length ? `Le règlement de consultation lu ne donne pas de pondération pour le lot ${lotActif}.` : 'Aucune pondération enregistrée pour ce marché. Chargez le règlement de consultation (Word ou PDF) : PRISM y lit le tableau « Critère / Sous-critères / Pondérations » de chaque groupe de lots. Le fichier est lu sur ce poste, rien n\'est transmis.'}
                  </div>
                );
                const res = notesPonderees({ questions, vendors: vendorsLot, lot: lotActif, groupe, manuelles: pond.manuelles });
                const setManuelle = (vn, cle, val) => majPond({ ...pond, manuelles: { ...pond.manuelles, [lotActif]: { ...(pond.manuelles?.[lotActif] || {}), [vn]: { ...(pond.manuelles?.[lotActif]?.[vn] || {}), [cle]: val } } } });
                const setPoids = (cle, val) => majPond({ ...pond, groupes: pond.groupes.map(g => g === groupe ? { ...g, criteres: g.criteres.map(c => c.cle === cle ? { ...c, poids: Math.max(0, Math.min(100, Number(val) || 0)) } : c) } : g) });
                const totalPoids = groupe.criteres.reduce((a, c) => a + c.poids, 0);
                const classes = [...vendorsLot].sort((a, b) => (res[b.name].note ?? -1) - (res[a.name].note ?? -1));
                return (
                  <>
                    <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginBottom: 8 }}>
                      Lots {groupe.lots.join(', ')}{pond.source ? ` — d'après « ${pond.source} »` : ''}. Les aspects technique et opérationnel viennent des notes du questionnaire technique ; les autres sont à saisir sur 5.
                      {totalPoids !== 100 && <strong style={{ color: '#b45309' }}> Attention : les pondérations totalisent {totalPoids} %.</strong>}
                    </div>
                    <div className="table-container" style={{ overflowX: 'auto' }}>
                      <table>
                        <thead>
                          <tr>
                            <th>Offre</th>
                            {groupe.criteres.map(c => (
                              <th key={c.cle} className="td-center" title={c.sousCriteres}>
                                {labelAspect(c.cle)}
                                <div style={{ fontWeight: 500, marginTop: 2 }}>
                                  <input type="number" min="0" max="100" value={c.poids} onChange={e => setPoids(c.cle, e.target.value)} style={{ width: 52, textAlign: 'right', fontSize: 12, padding: '1px 4px' }} /> %
                                </div>
                              </th>
                            ))}
                            <th className="td-center">Note pondérée /5</th>
                          </tr>
                        </thead>
                        <tbody>
                          {classes.map((v, rang) => {
                            const r = res[v.name];
                            return (
                              <tr key={v.name}>
                                <td style={{ fontWeight: 700, color: v.color }}>{rang + 1}. {v.label.split('(')[0].trim()}</td>
                                {groupe.criteres.map(c => {
                                  const a = r.parAspect[c.cle];
                                  const auto = ASPECTS.find(x => x.cle === c.cle)?.source === 'questionnaire';
                                  return (
                                    <td key={c.cle} className="td-center">
                                      {auto ? (
                                        <>
                                          <strong>{a.note !== null ? a.note.toFixed(2) : '—'}</strong>
                                          <div style={{ fontSize: 10.5, color: a.notees < a.total ? '#b45309' : 'var(--text-muted)' }}>{a.notees}/{a.total} questions notées</div>
                                        </>
                                      ) : (
                                        <input type="number" min="0" max="5" step="0.1" value={pond.manuelles?.[lotActif]?.[v.name]?.[c.cle] ?? ''} placeholder="—"
                                          onChange={e => setManuelle(v.name, c.cle, e.target.value)} style={{ width: 62, textAlign: 'center', fontSize: 13, padding: '2px 4px' }} />
                                      )}
                                    </td>
                                  );
                                })}
                                <td className="td-center">
                                  <strong style={{ fontSize: 15 }}>{r.note !== null ? r.note.toFixed(3) : '—'}</strong>
                                  {r.note !== null && r.poidsRenseigne < r.poidsTotal && <div style={{ fontSize: 10.5, color: '#b45309' }}>provisoire : {r.poidsRenseigne} % des critères notés</div>}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </>
                );
              })()}
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(220px,1fr))', gap: 12, marginBottom: 20 }}>
            {ranking.map((v, r) => (
              <div key={v.name} className="card">
                <div className="card-header" style={{ background: `linear-gradient(135deg,${v.color} 0%,${v.color}bb 100%)` }}>
                  <span style={{ fontSize: 20 }}>{MEDALS[r] || (r+1)}</span>
                  <div style={{ fontWeight: 700, fontSize: 13, color: '#fff' }}>{v.label.split('(')[0].trim()}</div>
                  <div style={{ marginLeft: 'auto', fontWeight: 800, fontSize: 18, color: '#fff' }}>
                    {v.avgScore !== null && v.avgScore !== undefined ? v.avgScore.toFixed(3) : '—'}
                  </div>
                </div>
                <div className="card-body" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  {questions.filter(qq => !qq.skipped[v.name] && qq.notes[v.name] !== null && !isNaN(qq.notes[v.name])).length} / {questions.length} critères notés
                </div>
              </div>
            ))}
          </div>
          {(() => {
            // Regroupe les questions par thème/catégorie et calcule la moyenne par vendor
            const themes = new Map();
            for (const q of questions) {
              const t = (q.theme || '').trim() || 'Sans catégorie';
              if (!themes.has(t)) themes.set(t, []);
              themes.get(t).push(q);
            }
            // Ne montre le graphe par catégorie que s'il y a au moins 2 catégories
            const themeKeys = Array.from(themes.keys());
            if (themeKeys.length < 2) return null;
            const chartData = themeKeys.map(t => {
              const qs = themes.get(t);
              const entry = { category: t.length > 35 ? t.substring(0, 32) + '…' : t };
              vendors.forEach(v => {
                const noted = qs.filter(q => !q.skipped[v.name] && q.notes[v.name] !== null && q.notes[v.name] !== undefined && !isNaN(q.notes[v.name]));
                entry[v.name] = noted.length > 0 ? +(noted.reduce((s, q) => s + q.notes[v.name], 0) / noted.length).toFixed(2) : null;
              });
              return entry;
            });
            return (
              <div className="card" style={{ marginBottom: 20 }}>
                <div className="card-header"><span className="card-title">Moyenne par catégorie</span></div>
                <div className="card-body" style={{ height: Math.max(280, themeKeys.length * 40) }}>
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={chartData} layout="vertical" margin={{ top: 4, right: 16, left: 8, bottom: 4 }}>
                      <CartesianGrid strokeDasharray="3 3" />
                      <XAxis type="number" domain={[0, 5]} ticks={[0,1,2,3,4,5]} tick={{ fontSize: 10 }} />
                      <YAxis type="category" dataKey="category" tick={{ fontSize: 10 }} width={140} />
                      <RechartsTooltip />
                      <RechartsLegend wrapperStyle={{ fontSize: 10 }} />
                      {vendors.map(v => (
                        <Bar key={v.name} dataKey={v.name} name={v.label.split('(')[0].trim()} fill={v.color + 'BB'} stroke={v.color} strokeWidth={1} radius={[0,3,3,0]} />
                      ))}
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>
            );
          })()}
          <div className="card">
            <div className="card-header"><span className="card-title">Détail par critère</span></div>
            <div className="table-container" style={{ border: 'none', borderRadius: 0 }}>
              <table>
                <thead>
                  <tr>
                    <th>#</th><th>Critère</th>
                    {vendors.map(v => <th key={v.name} className="td-center" style={{ color: v.color }}>{v.initials}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {questions.map((qq, i) => (
                    <tr key={i}>
                      <td className="td-mono" style={{ fontSize: 11 }}>{qq.num}</td>
                      <td style={{ fontSize: 11, maxWidth: 300 }}>{qq.question.length > 60 ? qq.question.substring(0,60) + '…' : qq.question}</td>
                      {vendors.map(v => {
                        const isSkip = !!qq.skipped[v.name];
                        const n = qq.notes[v.name];
                        const hasN = n !== null && n !== undefined && !isNaN(n);
                        return (
                          <td key={v.name} className="td-center">
                            {isSkip
                              ? <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>N/N</span>
                              : hasN
                                ? <span className="score-chip" style={{ background: noteColor(n)+'18', color: noteColor(n), fontSize: 11 }}>{n.toFixed(2)}</span>
                                : <span style={{ color: 'var(--text-muted)' }}>—</span>
                            }
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {showHistory && (() => {
        const history = getHistory(id);
        function timeAgo(ts) {
          const diff = Date.now() - ts;
          if (diff < 60000) return 'il y a ' + Math.max(1, Math.floor(diff / 1000)) + 's';
          if (diff < 3600000) return 'il y a ' + Math.floor(diff / 60000) + ' min';
          if (diff < 86400000) return 'il y a ' + Math.floor(diff / 3600000) + 'h';
          return 'il y a ' + Math.floor(diff / 86400000) + 'j';
        }
        return (
          <div style={{
            marginTop: 16, background: 'var(--surface-subtle, #f8fafc)', border: '1px solid var(--border, #e2e8f0)',
            borderRadius: 8, padding: 12, maxHeight: 300, overflowY: 'auto',
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <span style={{ fontWeight: 700, fontSize: 13, color: 'var(--text-primary)' }}>Historique des modifications</span>
              <button className="btn btn-outline btn-sm" style={{ fontSize: 10, padding: '2px 8px' }} onClick={() => setShowHistory(false)}>Fermer</button>
            </div>
            {history.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-muted)', fontStyle: 'italic' }}>Aucune modification enregistree.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {[...history].reverse().map((entry, i) => (
                  <div key={i} style={{
                    display: 'flex', alignItems: 'center', gap: 8, fontSize: 11,
                    padding: '4px 8px', background: i % 2 === 0 ? '#fff' : 'transparent', borderRadius: 4,
                  }}>
                    <span style={{ color: 'var(--text-muted)', minWidth: 70, fontSize: 10 }}>{timeAgo(entry.timestamp)}</span>
                    <span style={{ fontWeight: 600, color: 'var(--text-primary)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {(entry.questionLabel || '').length > 40 ? entry.questionLabel.substring(0, 38) + '...' : entry.questionLabel}
                    </span>
                    <span style={{ color: 'var(--blue, #2563eb)', fontWeight: 600, minWidth: 60 }}>{entry.vendor.length > 10 ? entry.vendor.substring(0, 8) + '..' : entry.vendor}</span>
                    <span style={{ color: '#ef4444', fontWeight: 600 }}>{entry.oldValue != null ? Number(entry.oldValue).toFixed(2) : '--'}</span>
                    <span style={{ color: 'var(--text-muted)' }}>&rarr;</span>
                    <span style={{ color: '#10b981', fontWeight: 600 }}>{entry.newValue != null ? Number(entry.newValue).toFixed(2) : '--'}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })()}
    </Layout>
  );
}
