import React, { useState, useMemo, useRef, useCallback, useEffect } from "react";

// Cache mémoire (module-level) pour conserver dossier + résultats d'analyse
// entre les navigations de pages, sans cleaner à chaque démontage du composant.
const __sessionCache = new Map();
function getSession(id) {
  if (!__sessionCache.has(id)) __sessionCache.set(id, {});
  return __sessionCache.get(id);
}
function patchSession(id, fields) {
  __sessionCache.set(id, { ...getSession(id), ...fields });
}
import { useParams, useNavigate } from "react-router-dom";
import * as XLSX from "xlsx";
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell,
  RadarChart, PolarGrid, PolarAngleAxis, Radar, Legend,
} from "recharts";

import Layout from "../../components/Layout";
import MarcheNavTabs from "../../components/MarcheNavTabs";
import WorkflowStepToggle from "../../components/WorkflowStepToggle";
import { marches, getAnalyseConfig } from "../../data/mockData";
import {
  scanAnnuaire, compileQT, compileRSE, compileBPU, compileChiffrage, download,
  bundleResponsesByDocType,
} from "../../utils/analyseFolder";
import { useMarcheMeta } from "../../context/MarcheMetaContext";
import StandardisationBpuTab, { primeBpuCache } from "./StandardisationBpuTab";
import StandardisationQuestionnaireTab, { primeQuestionnaireCache, buildNotationSession } from "./StandardisationQuestionnaireTab";
import { lancerPipelineOffres, lirePipeline, resumePipeline, exporterPrix, exporterQuestionnaire, exporterPieces, comparatifDepuisPrix } from "./pipelineOffres";
import { useNotation } from "../../context/NotationContext";
import QualityControlTab from "./QualityControlTab";
import DocTemplatesTab from "./DocTemplatesTab";
import ClassementClccTab from "./ClassementClccTab";
import SyntheseOffresTab from "./SyntheseOffresTab";
import { useNewMarches } from "../../context/NewMarchesContext";
// PALETTE & HELPERS

const PALETTE = ["#2563eb","#16a34a","#dc2626","#9333ea","#f59e0b","#0891b2","#db2777","#0d9488"];

const scoreColor = v => {
  if (v == null) return "#94a3b8";
  if (v >= 4.5) return "#16a34a";
  if (v >= 3.5) return "#2563eb";
  if (v >= 2.5) return "#f59e0b";
  return "#dc2626";
};

const scoreBg = v => {
  if (v == null) return { background:"#f1f5f9", color:"#94a3b8", border:"1px solid #e2e8f0" };
  if (v >= 4.5) return { background:"#f0fdf4", color:"#166534", border:"1px solid #bbf7d0" };
  if (v >= 3.5) return { background:"#eff6ff", color:"#1d4ed8", border:"1px solid #bfdbfe" };
  if (v >= 2.5) return { background:"#fffbeb", color:"#b45309", border:"1px solid #fde68a" };
  return { background:"#fef2f2", color:"#b91c1c", border:"1px solid #fecaca" };
};

const recoBadge = r => {
  if (!r) return null;
  if (r.includes("Recommand")) return { bg:"#f0fdf4", text:"#166534", border:"#86efac" };
  if (r.includes("Alternatif") || r.includes("consid")) return { bg:"#eff6ff", text:"#1d4ed8", border:"#93c5fd" };
  if (r.includes("Acceptable")) return { bg:"#fffbeb", text:"#b45309", border:"#fcd34d" };
  if (r.includes("Non") || r.includes("cart")) return { bg:"#fef2f2", text:"#b91c1c", border:"#fca5a5" };
  return { bg:"#f8fafc", text:"#1e293b", border:"#e2e8f0" };
};

function sectionIcon(name) {
  const n = name.toLowerCase();
  if (n.includes("techn") || n.includes("physique")) return "\u{1F52C}";
  if (n.includes("clinique")) return "\u{1F3E5}";
  if (n.includes("financ")) return "\u{1F4B0}";
  if (n.includes("tco")) return "\u{1F4CA}";
  if (n.includes("rse")) return "\u{1F331}";
  return "\u{1F4CB}";
}

function sectionAxe(name) {
  const n = name.toLowerCase();
  if (n.includes("techn") || n.includes("physique")) return "Technique";
  if (n.includes("clinique")) return "Clinique";
  if (n.includes("financ") || n.includes("tco")) return "Financier";
  if (n.includes("rse")) return "RSE";
  return name.split(" ")[0];
}

const CustomTooltip = ({ active, payload, label }) => {
  if (!active || !payload?.length) return null;
  return (
    <div style={{ background:"#1e293b", border:"1px solid #334155", borderRadius:8, padding:"10px 14px" }}>
      <p style={{ color:"#94a3b8", fontSize:11, marginBottom:4, fontWeight: 500 }}>{label}</p>
      {payload.map((p, i) => (
        <p key={i} style={{ color:"#f1f5f9", fontSize:13, fontWeight:600 }}>
          {p.value?.toFixed ? p.value.toFixed(3) : p.value}{" "}
          <span style={{ color:"#64748b", fontWeight:400 }}>/5</span>
        </p>
      ))}
    </div>
  );
};

// PARSER

function findSheet(wb, candidates) {
  for (const c of candidates) {
    if (wb.Sheets[c]) return wb.Sheets[c];
  }
  const prefix = candidates[0].split("_")[0].toLowerCase();
  const found = wb.SheetNames.find(n => n.toLowerCase().startsWith(prefix));
  return found ? wb.Sheets[found] : null;
}

function makeQKey(axe, critere, sousCritere, question) {
  return [axe, critere, sousCritere, question].join("|||");
}

function parseAnalyseExcel(wb) {
  const toRows = ws =>
    ws ? XLSX.utils.sheet_to_json(ws, { header:1, defval:"" }) : [];

  // Offres
  const rawOffres = toRows(findSheet(wb, ["Offres"]));
  const titre = String(rawOffres[0]?.[0] || "");
  const marcheParts = titre.split("—").map(s => s.trim());
  const marche = {
    reference: marcheParts[0] || "",
    lot:       marcheParts[1] || "",
    acheteur:  "Unicancer",
  };
  const offres = rawOffres.slice(2).filter(r => r[0]).map(r => ({
    id:          String(r[0]).trim(),
    fournisseur: String(r[1]).trim(),
    equipement:  String(r[2]).trim(),
    variante:    String(r[3]).trim(),
    statut:      String(r[6] || r[4] || "").trim(),
  }));
  const fournisseurs = [...new Set(offres.map(o => o.fournisseur))];
  const colors = Object.fromEntries(fournisseurs.map((f, i) => [f, PALETTE[i % PALETTE.length]]));

  // Notation_Synthese
  const rawNote = toRows(findSheet(wb, ["Notation_Synthèse","Notation_Synthese","Notation_Synthése"]));
  const noteHdr = rawNote[1] || [];
  const noteEquipements = noteHdr.slice(2, -1).filter(Boolean).map(String);
  const sections = rawNote.slice(2, -1)
    .filter(r => r[0] && !String(r[0]).toUpperCase().includes("TOTAL"))
    .map(r => {
      const name  = String(r[0]).trim();
      const poids = parseFloat(String(r[1]).replace("%","")) || 0;
      const scoreParOffre = {};
      noteEquipements.forEach((eq, i) => {
        const partial = parseFloat(r[2 + i]) || 0;
        scoreParOffre[eq] = poids > 0
          ? parseFloat((partial / (poids / 100)).toFixed(3))
          : 0;
      });
      return { name, poids, icon: sectionIcon(name), axe: sectionAxe(name), scoreParOffre };
    });
  const totalRow = rawNote[rawNote.length - 1] || [];
  const totalScores = {};
  noteEquipements.forEach((eq, i) => { totalScores[eq] = parseFloat(totalRow[2 + i]) || 0; });

  // Classement_Final
  const rawClass = toRows(findSheet(wb, ["Classement_Final"]));
  const classement = rawClass.slice(2).filter(r => r[1]).map(r => ({
    rang:           parseInt(r[0]) || 99,
    fournisseur:    String(r[1]).trim(),
    equipement:     String(r[2]).trim(),
    variante:       String(r[3]).trim(),
    scoreTotal:     parseFloat(r[4]) || 0,
    scoreTech:      parseFloat(r[5]) || null,
    scoreFin:       parseFloat(r[6]) || null,
    recommandation: String(r[7] || "").trim() || null,
  })).sort((a, b) => a.rang - b.rang);

  // Criteres_Detailles
  const rawCrit = toRows(findSheet(wb, ["Critères_Détaillés","Criteres_Detailles"]));
  const critHdr = rawCrit[0] || [];
  const critEquipements = [];
  for (let i = 5; i < critHdr.length; i += 2) {
    const h = String(critHdr[i] || "");
    const name = h.includes("\n") ? h.split("\n")[1].trim() : h.replace(/^Réponse\s*/u,"").trim();
    if (name) critEquipements.push(name);
  }
  const criteres = rawCrit.slice(1).filter(r => r[3]).map(r => {
    const notes = {}, reponses = {};
    critEquipements.forEach((eq, i) => {
      const resp    = r[5 + i * 2];
      const noteVal = r[6 + i * 2];
      if (resp !== "" && resp != null) reponses[eq] = String(resp).slice(0, 600);
      if (noteVal !== "" && noteVal != null) {
        const n = parseFloat(noteVal);
        if (!isNaN(n)) notes[eq] = n;
      }
    });
    const axe         = String(r[0]).trim();
    const critere     = String(r[1]).trim();
    const sousCritere = String(r[2]).trim();
    const question    = String(r[3]).trim();
    return {
      axe, critere, sousCritere, question,
      methodologie: r[4] ? String(r[4]).trim().slice(0, 160) : null,
      notes, reponses,
      qKey: makeQKey(axe, critere, sousCritere, question),
    };
  }).filter(c => Object.keys(c.notes).length > 0 || Object.keys(c.reponses).length > 0);

  // Prix_TCO
  const rawTCO = toRows(findSheet(wb, ["Prix_TCO"]));
  const tcoHdr = rawTCO[1] || [];
  const tcoEquipements = tcoHdr.slice(1, -1).filter(Boolean).map(String);
  const prixTCO = rawTCO.slice(2).filter(r => r[0]).map(r => {
    const values = {};
    tcoEquipements.forEach((eq, i) => { values[eq] = r[1 + i]; });
    return { indicateur: String(r[0]).trim(), values };
  });

  if (!offres.length) throw new Error("Feuille Offres vide ou non trouvée");
  if (!sections.length) throw new Error("Feuille Notation_Synthèse vide ou non trouvée");

  return { marche, offres, fournisseurs, colors, classement, sections, criteres, prixTCO, totalScores, noteEquipements };
}

// FOLDER PICKER ZONE

function FolderPickerZone({ onScan, scanning, scanProgress, dirPath, warning, nbFournisseurs, onBundle, bundling, bundleProgress, onDropFolder, onCancel }) {
  const supportsApi = typeof window !== 'undefined' && 'showDirectoryPicker' in window;
  const [dragOver, setDragOver] = React.useState(false);

  function handleDragOver(e) {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(true);
  }
  function handleDragLeave(e) {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
  }
  async function handleDrop(e) {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    const items = e.dataTransfer.items;
    if (!items || !items.length) return;
    const item = items[0];
    // Try modern getAsFileSystemHandle first
    if (item.getAsFileSystemHandle) {
      try {
        const handle = await item.getAsFileSystemHandle();
        if (handle && handle.kind === 'directory') {
          onDropFolder(handle);
          return;
        }
      } catch (_) {}
    }
    // Fallback: webkitGetAsEntry
    if (item.webkitGetAsEntry) {
      const entry = item.webkitGetAsEntry();
      if (entry && entry.isDirectory) {
        // webkitGetAsEntry doesn't give a FileSystemDirectoryHandle,
        // so we can't use it directly with our scanner. Inform the user.
        alert('Le glisser-déposer de dossiers nécessite Chrome 86+ ou Edge 86+. Utilisez le bouton "Sélectionner le dossier" à la place.');
        return;
      }
    }
  }

  const dropZoneStyle = {
    border: dragOver ? '2px dashed #2563eb' : '2px dashed transparent',
    background: dragOver ? '#eff6ff' : 'transparent',
    borderRadius: 8,
    padding: 12,
    transition: 'border-color 0.2s, background 0.2s',
  };

  return (
    <div className="card" style={{ marginBottom:16 }}>
      <div className="card-header"><span className="card-title">Dossier de l&apos;AO</span></div>
      <div className="card-body">
        <div
          style={dropZoneStyle}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          <div style={{ display:"flex", alignItems:"center", gap:12, flexWrap:"wrap" }}>
            <button className="btn btn-outline" onClick={() => onScan('pick')} disabled={!supportsApi || scanning}>
              Sélectionner le dossier…
            </button>
            <span style={{ fontSize:12, color:"var(--text-muted)", fontStyle:"italic" }}>ou glissez un dossier ici</span>
            {dirPath && (
              <>
                <div>
                  <div style={{ fontSize:11, color:"var(--text-muted)", marginBottom:2 }}>Dossier :</div>
                  <code style={{ background:"var(--bg)", border:"1px solid var(--border)", padding:"4px 10px", borderRadius:5, fontSize:12 }}>{dirPath}</code>
                </div>
                <button className="btn btn-primary" onClick={() => onScan('scan')} disabled={scanning}
                  style={{ maxWidth: 420, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {scanning ? (scanProgress || 'Analyse en cours…') : 'Analyser'}
                </button>
                {scanning && onCancel && (
                  <button className="btn btn-outline" onClick={onCancel} title="Arrête l'analyse en cours">Annuler</button>
                )}
                {/* L'archive « par type de document » a été retirée : elle ne suivait pas la structure du SharePoint
                    (Offre / Notification / Avenants) et faisait doublon avec l'étape « Publier aux centres ». */}
              </>
            )}
            {nbFournisseurs > 0 && !scanning && (
              <span style={{ fontSize:12, color:"#15803d", fontWeight:600, background:"#f0fdf4", border:"1px solid #bbf7d0", borderRadius:6, padding:"3px 10px" }}>
                ✓ {nbFournisseurs} fournisseur{nbFournisseurs > 1 ? 's' : ''} détecté{nbFournisseurs > 1 ? 's' : ''}
              </span>
            )}
          </div>
        </div>
        {/* Barre de progression pendant le scan */}
        {scanning && (
          <div style={{
            marginTop: 12, padding: '12px 16px', borderRadius: 10,
            background: 'linear-gradient(135deg, #eff6ff 0%, #f0f9ff 100%)',
            border: '1px solid #bfdbfe',
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
              <div style={{
                width: 20, height: 20, borderRadius: '50%',
                border: '3px solid #3b82f6', borderTopColor: 'transparent',
                animation: 'spin 0.8s linear infinite',
              }} />
              <span style={{ fontSize: 13, fontWeight: 600, color: '#1e40af' }}>
                Analyse en cours...
              </span>
            </div>
            <div style={{ fontSize: 12, color: '#3b82f6', marginLeft: 30 }}>
              {scanProgress || 'Initialisation...'}
            </div>
            <div style={{
              marginTop: 8, height: 4, borderRadius: 2, background: '#dbeafe', overflow: 'hidden',
            }}>
              <div style={{
                height: '100%', borderRadius: 2, background: 'linear-gradient(90deg, #3b82f6, #60a5fa)',
                animation: 'progressPulse 1.5s ease-in-out infinite',
                width: '40%',
              }} />
            </div>
            <style>{`
              @keyframes spin { to { transform: rotate(360deg); } }
              @keyframes progressPulse {
                0% { transform: translateX(-100%); }
                100% { transform: translateX(350%); }
              }
            `}</style>
          </div>
        )}
        {!supportsApi && (
          <div style={{ marginTop:8, fontSize:12, color:"#d97706" }}>
            Navigateur non compatible — Chrome ou Edge requis.
          </div>
        )}
        {warning && <div style={{ marginTop:8, fontSize:12, color:"#d97706" }}>Avertissement : {warning}</div>}
      </div>
    </div>
  );
}

// OVERVIEW TAB

function OverviewTab({ data }) {
  const { classement, sections, offres, colors } = data;
  const top5eq = classement.slice(0, 5).map(c => c.equipement);

  const radarData = sections.map(s => {
    const row = { axe: s.name.length > 14 ? s.name.slice(0,14) + "…" : s.name, fullName: s.name };
    Object.entries(s.scoreParOffre).forEach(([eq, v]) => { row[eq] = v; });
    return row;
  });

  return (
    <div>
      <h3 style={{ fontSize:15, fontWeight:800, color:"var(--text-primary)", marginBottom:16 }}>
        Classement final &mdash; Score global /5
      </h3>
      <div style={{ display:"flex", flexDirection:"column", gap:8, marginBottom:32 }}>
        {classement.map((item, i) => {
          const b = recoBadge(item.recommandation);
          const pct = Math.min((item.scoreTotal / 5) * 100, 100).toFixed(1);
          const col = colors[item.fournisseur] || "#64748b";
          return (
            <div key={i} style={{
              display:"flex", alignItems:"center", gap:12, padding:"12px 16px",
              background: i === 0 ? "var(--surface-subtle)" : "#fff",
              borderRadius:"var(--radius-lg)",
              border: i === 0 ? "2px solid #16a34a" : "1px solid var(--color-border)",
            }}>
              <span style={{ fontWeight:900, fontSize:18, width:28, textAlign:"center",
                color: i===0?"#16a34a":i===1?"#2563eb":i===2?"#9333ea":"#94a3b8" }}>
                {i===0?"\u{1F947}":i===1?"\u{1F948}":i===2?"\u{1F949}":item.rang}
              </span>
              <div style={{ flex:1 }}>
                <div style={{ display:"flex", alignItems:"center", gap:8, marginBottom:4, flexWrap:"wrap" }}>
                  <span style={{ fontWeight:700, fontSize:14, color:"var(--text-primary)" }}>{item.equipement}</span>
                  {item.variante && <span style={{ fontSize:10, color:"var(--text-muted)", background:"var(--surface-subtle)", padding:"2px 6px", borderRadius:4 }}>{item.variante}</span>}
                  <span style={{ fontSize:11, color:col, fontWeight:700 }}>{item.fournisseur}</span>
                  {b && item.recommandation && (
                    <span style={{ background:b.bg, color:b.text, border:"1px solid "+b.border, fontSize:10, fontWeight:600, padding:"2px 8px", borderRadius:6 }}>
                      {item.recommandation.replace(/[✅⭐⚠️❌]\s?/g,"").trim()}
                    </span>
                  )}
                </div>
                <div className="progress">
                  <div className="progress-fill" style={{ width:pct+"%", background:scoreColor(item.scoreTotal) }} />
                </div>
              </div>
              <span style={{ fontWeight:900, fontSize:18, color:scoreColor(item.scoreTotal), minWidth:40, textAlign:"right" }}>
                {item.scoreTotal.toFixed(3)}
              </span>
            </div>
          );
        })}
      </div>

      <h3 style={{ fontSize:15, fontWeight:800, color:"var(--text-primary)", marginBottom:16 }}>
        Scores moyens par section
      </h3>
      <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill, minmax(220px,1fr))", gap:12, marginBottom:32 }}>
        {sections.map(s => {
          const vals = Object.values(s.scoreParOffre).filter(v => v != null);
          const moy = vals.length ? vals.reduce((a,b)=>a+b,0)/vals.length : 0;
          const best = Object.entries(s.scoreParOffre).sort(([,a],[,b])=>b-a)[0];
          return (
            <div key={s.name} style={{ background:"var(--surface-subtle)", border:"1px solid var(--color-border)", borderRadius:"var(--radius-lg)", padding:"14px 16px" }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start", marginBottom:8 }}>
                <div>
                  <p style={{ fontSize:11, color:"var(--text-secondary)", fontWeight:700, marginBottom:2 }}>{s.icon} {s.name}</p>
                  <p style={{ fontSize:10, color:"var(--text-muted)" }}>Poids {s.poids}%</p>
                </div>
                <span style={{ fontSize:22, fontWeight:900, color:scoreColor(moy) }}>{moy.toFixed(2)}</span>
              </div>
              <div className="progress" style={{ marginBottom:6 }}>
                <div className="progress-fill" style={{ width:((moy/5)*100)+"%", background:scoreColor(moy) }} />
              </div>
              <p style={{ fontSize:10, color:"var(--text-muted)" }}>
                Meilleur : <span style={{ fontWeight:700, color:"var(--text-primary)" }}>{best?.[0]}</span>
                <span> ({best?.[1]?.toFixed(2)})</span>
              </p>
            </div>
          );
        })}
      </div>

      <h3 style={{ fontSize:15, fontWeight:800, color:"var(--text-primary)", marginBottom:12 }}>
        Radar &mdash; Top 5 offres
      </h3>
      <ResponsiveContainer width="100%" height={360}>
        <RadarChart data={radarData} margin={{ top:10, right:30, bottom:10, left:30 }}>
          <PolarGrid stroke="var(--color-border)" />
          <PolarAngleAxis dataKey="axe" tick={{ fontSize:11, fill:"#475569", fontWeight:600 }} />
          {top5eq.map((eq, i) => {
            const offre = offres.find(o => o.equipement === eq);
            const col = colors[offre?.fournisseur] || PALETTE[i];
            return (
              <Radar key={eq} name={eq} dataKey={eq} stroke={col} fill={col} fillOpacity={0.07} strokeWidth={2} dot={{ r:3 }} />
            );
          })}
          <Legend formatter={v => <span style={{ fontSize:11, color:"#475569" }}>{v}</span>} />
          <Tooltip content={<CustomTooltip />} />
        </RadarChart>
      </ResponsiveContainer>

      <h3 style={{ fontSize:15, fontWeight:800, color:"var(--text-primary)", marginBottom:16, marginTop:32 }}>
        Histogrammes de préférences par section
      </h3>
      <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill, minmax(360px, 1fr))", gap:20, marginBottom:16 }}>
        {sections.map(s => {
          const barData = Object.entries(s.scoreParOffre)
            .filter(([, v]) => v != null)
            .sort(([, a], [, b]) => b - a)
            .map(([eq, v]) => {
              const offre = offres.find(o => o.equipement === eq);
              return { name: eq, score: parseFloat(v.toFixed(3)), color: colors[offre?.fournisseur] || "#64748b" };
            });
          if (!barData.length) return null;
          return (
            <div key={s.name} style={{ background:"var(--surface-subtle)", border:"1px solid var(--color-border)", borderRadius:"var(--radius-lg)", padding:"16px 16px 8px 16px" }}>
              <p style={{ fontSize:12, fontWeight:700, color:"var(--text-secondary)", marginBottom:10 }}>
                {s.icon} {s.name}
                <span style={{ fontWeight:400, color:"var(--text-muted)", marginLeft:6 }}>({s.poids}%)</span>
              </p>
              <ResponsiveContainer width="100%" height={Math.max(80, barData.length * 30)}>
                <BarChart layout="vertical" data={barData} margin={{ top:0, right:50, bottom:0, left:0 }}>
                  <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="var(--color-border)" />
                  <XAxis type="number" domain={[0, 5]} tick={{ fontSize:10, fill:"#94a3b8" }} tickCount={6} />
                  <YAxis type="category" dataKey="name" tick={{ fontSize:10, fill:"#475569" }} width={100} />
                  <Tooltip formatter={(v) => [v.toFixed(3), "Score /5"]} />
                  <Bar dataKey="score" radius={[0, 3, 3, 0]}>
                    {barData.map((d, i) => <Cell key={i} fill={d.color} />)}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// NOTE SLIDER

function NoteSlider({ value, onChange, vendorColor }) {
  const isSkip   = value === "skip";
  const hasNote  = value !== null && value !== undefined && !isSkip;
  const bg       = hasNote ? scoreBg(value) : null;

  if (isSkip) {
    return (
      <div style={{ display:"flex", alignItems:"center", gap:8 }}>
        <span style={{
          fontSize:11, fontWeight:700, padding:"4px 12px", borderRadius:8,
          background:"#f1f5f9", color:"#64748b", border:"1px solid #cbd5e1",
        }}>Non noté</span>
        <button onClick={() => onChange(null)} style={{
          fontSize:10, color:"var(--color-primary)", background:"none",
          border:"none", cursor:"pointer", textDecoration:"underline",
        }}>Remettre</button>
      </div>
    );
  }

  return (
    <div>
      <div style={{ display:"flex", alignItems:"center", gap:8, marginBottom:4 }}>
        <span style={{ fontSize:12, fontWeight:700, color:"var(--text-muted)", minWidth:42 }}>Note :</span>
        <span style={{ fontWeight:900, fontSize:20, minWidth:36, color: hasNote ? bg.color : "#cbd5e1" }}>
          {hasNote ? value.toFixed(1) : "—"}
        </span>
        <span style={{ fontSize:11, color:"var(--text-muted)" }}>/5</span>
        <div style={{ marginLeft:"auto", display:"flex", gap:6 }}>
          {hasNote && (
            <button onClick={() => onChange(null)} style={{
              fontSize:10, color:"var(--text-muted)", background:"none",
              border:"none", cursor:"pointer", textDecoration:"underline",
            }}>Effacer</button>
          )}
          <button onClick={() => onChange("skip")} style={{
            fontSize:10, color:"#64748b", background:"#f1f5f9",
            border:"1px solid #cbd5e1", borderRadius:6, cursor:"pointer", padding:"2px 8px",
          }}>Non noté</button>
        </div>
      </div>
      <input
        type="range" min="0" max="5" step="0.5"
        value={hasNote ? value : 0}
        onChange={e => onChange(parseFloat(e.target.value))}
        style={{
          width:"100%", cursor:"pointer",
          opacity: hasNote ? 1 : 0.35,
          accentColor: vendorColor || "var(--color-primary)",
        }}
      />
      <div style={{ display:"flex", justifyContent:"space-between", padding:"0 1px" }}>
        {[0,1,2,3,4,5].map(v => (
          <span key={v} style={{ fontSize:9, color:"var(--text-muted)" }}>{v}</span>
        ))}
      </div>
    </div>
  );
}

// STEP NOTATION VIEW

function StepNotationView({ criteres, offresNotes, section, onSetNote }) {
  // Group by critère
  const critGroups = useMemo(() => {
    const g = {};
    for (const c of criteres) {
      const key = c.critere || "Général";
      if (!g[key]) g[key] = [];
      g[key].push(c);
    }
    return g;
  }, [criteres]);

  const critNames = Object.keys(critGroups);
  const [selectedCrit, setSelectedCrit] = useState(() => critNames[0] || "");
  const [qIdx, setQIdx]                 = useState(0);
  const [expanded, setExpanded]         = useState({});

  const currentGroup = critGroups[selectedCrit] || [];
  const safeIdx      = Math.min(qIdx, currentGroup.length - 1);
  const q            = currentGroup[safeIdx];

  function selectCrit(name) { setSelectedCrit(name); setQIdx(0); setExpanded({}); }
  function goTo(i)           { setQIdx(i); setExpanded({}); }

  if (!q) return (
    <p style={{ color:"var(--text-muted)", fontSize:13, padding:"20px 0" }}>Aucun critère disponible.</p>
  );

  const total      = currentGroup.length;
  const notedGroup = currentGroup.filter(c => Object.values(c.notes).some(v => typeof v === "number")).length;
  const notedTotal = criteres.filter(c => Object.values(c.notes).some(v => typeof v === "number")).length;
  const pct        = ((safeIdx + 1) / total * 100).toFixed(1);
  const TRUNC      = 320;

  // Jump window
  const winSize  = 9;
  const half     = Math.floor(winSize / 2);
  const winStart = Math.max(0, Math.min(safeIdx - half, total - winSize));
  const winEnd   = Math.min(total, winStart + winSize);
  const jumpIdxs = Array.from({ length: winEnd - winStart }, (_, i) => winStart + i);

  return (
    <div>
      {/* ── Critère selector ── */}
      <div style={{ marginBottom:16 }}>
        <p style={{ fontSize:11, fontWeight:700, color:"var(--text-muted)", textTransform:"uppercase",
          letterSpacing:1, marginBottom:8 }}>
          Catégories &mdash; {notedTotal}/{criteres.length} questions notées au total
        </p>
        <div style={{ display:"flex", gap:8, flexWrap:"wrap" }}>
          {critNames.map(name => {
            const grp     = critGroups[name];
            const noted   = grp.filter(c => Object.values(c.notes).some(v => typeof v === "number")).length;
            const isActive = name === selectedCrit;
            const allNoted = noted === grp.length;
            return (
              <button key={name} onClick={() => selectCrit(name)} style={{
                padding:"6px 14px", borderRadius:"var(--radius-lg)", cursor:"pointer",
                border: isActive ? "2px solid var(--color-primary)" : "1px solid var(--color-border)",
                background: isActive ? "var(--color-primary-bg)" : allNoted ? "#f0fdf4" : "var(--surface-subtle)",
                color: isActive ? "var(--color-primary)" : allNoted ? "#166534" : "var(--text-secondary)",
                fontWeight: isActive ? 700 : 500, fontSize:12,
                display:"flex", alignItems:"center", gap:6,
              }}>
                <span>{name}</span>
                <span style={{
                  fontSize:10, padding:"1px 7px", borderRadius:10,
                  background: isActive ? "var(--color-primary)" : allNoted ? "#bbf7d0" : "var(--color-border)",
                  color: isActive ? "#fff" : allNoted ? "#166534" : "var(--text-muted)",
                  fontWeight:700,
                }}>{noted}/{grp.length}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* ── Progress bar ── */}
      <div style={{ marginBottom:14 }}>
        <div style={{ display:"flex", justifyContent:"space-between", marginBottom:5, flexWrap:"wrap", gap:4 }}>
          <span style={{ fontSize:12, color:"var(--text-secondary)" }}>
            <strong style={{ color:"var(--color-primary)" }}>{selectedCrit}</strong>
            {" — Question "}<strong>{safeIdx + 1}</strong>/{total}
            {" — "}<strong style={{ color:"#16a34a" }}>{notedGroup}</strong>
            <span style={{ color:"var(--text-muted)" }}> notées</span>
          </span>
          <span style={{ fontSize:11, color:"var(--text-muted)" }}>
            {section.name} · {section.poids}%
          </span>
        </div>
        <div style={{ height:5, background:"var(--color-border)", borderRadius:3, overflow:"hidden" }}>
          <div style={{ height:"100%", width:pct+"%", background:"var(--color-primary)", borderRadius:3, transition:"width 0.25s" }} />
        </div>
      </div>

      {/* ── Sous-critère breadcrumb ── */}
      {q.sousCritere && (
        <div style={{ display:"flex", alignItems:"center", gap:6, flexWrap:"wrap", marginBottom:12 }}>
          <span style={{ fontSize:11, fontWeight:700, color:"var(--text-secondary)",
            background:"var(--surface-subtle)", padding:"2px 10px", borderRadius:12,
            border:"1px solid var(--color-border)" }}>
            {selectedCrit}
          </span>
          <span style={{ color:"var(--text-muted)", fontSize:13 }}>›</span>
          <span style={{ fontSize:11, color:"var(--text-muted)", background:"var(--surface-subtle)",
            padding:"2px 10px", borderRadius:12, border:"1px solid var(--color-border)" }}>
            {q.sousCritere}
          </span>
        </div>
      )}

      {/* ── Question card ── */}
      <div style={{
        background:"var(--surface-subtle)", border:"2px solid var(--color-border)",
        borderRadius:"var(--radius-xl)", padding:"18px 22px", marginBottom:20,
      }}>
        <p style={{ fontSize:15, fontWeight:700, color:"var(--text-primary)", lineHeight:1.65, margin:"0 0 10px 0" }}>
          {q.question}
        </p>
        {q.methodologie && (
          <div style={{ padding:"8px 12px", background:"#eff6ff", borderRadius:"var(--radius-md)", borderLeft:"3px solid var(--color-primary)" }}>
            <p style={{ fontSize:11, color:"var(--color-primary)", margin:0, lineHeight:1.5 }}>
              → {q.methodologie}
            </p>
          </div>
        )}
      </div>

      {/* ── Vendor cards ── */}
      <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill, minmax(270px, 1fr))", gap:14, marginBottom:24 }}>
        {offresNotes.map((o) => {
          const resp    = q.reponses[o.equipement];
          const note    = q.notes[o.equipement];
          const rKey    = q.qKey + "||" + o.equipement;
          const isExp   = !!expanded[rKey];
          const shortR  = resp && resp.length > TRUNC ? resp.slice(0, TRUNC) + "…" : resp;
          const hasNote = note != null;
          return (
            <div key={o.equipement} style={{
              border:`2px solid ${hasNote ? o.color : "var(--color-border)"}`,
              borderRadius:"var(--radius-lg)", padding:"14px 16px",
              background: hasNote ? o.color + "0d" : "#fff",
              display:"flex", flexDirection:"column", gap:12,
              transition:"border-color 0.2s, background 0.2s",
            }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start" }}>
                <div>
                  <div style={{ fontWeight:700, fontSize:13, color:o.color }}>{o.equipement}</div>
                  <div style={{ fontSize:10, color:"var(--text-muted)", marginTop:1 }}>{o.fournisseur}</div>
                </div>
                {o.score != null && (
                  <span style={{ fontSize:11, fontWeight:700, color:"var(--text-muted)",
                    background:"var(--surface-subtle)", padding:"2px 8px", borderRadius:6,
                    border:"1px solid var(--color-border)", flexShrink:0 }}>
                    moy. {o.score.toFixed(2)}/5
                  </span>
                )}
              </div>
              <div style={{ flex:1, minHeight:40 }}>
                {resp ? (
                  <>
                    <p style={{ fontSize:11, color:"var(--text-secondary)", lineHeight:1.6, margin:0 }}>
                      {isExp ? resp : shortR}
                    </p>
                    {resp.length > TRUNC && (
                      <button
                        onClick={() => setExpanded(prev => ({ ...prev, [rKey]: !isExp }))}
                        style={{ fontSize:10, color:"var(--color-primary)", background:"none", border:"none",
                          cursor:"pointer", padding:"4px 0", textDecoration:"underline" }}>
                        {isExp ? "Voir moins" : "Voir plus"}
                      </button>
                    )}
                  </>
                ) : (
                  <p style={{ fontSize:11, color:"#cbd5e1", fontStyle:"italic", margin:0 }}>Pas de réponse</p>
                )}
              </div>
              <NoteSlider
                value={note ?? null}
                onChange={val => onSetNote(q.qKey, o.equipement, val)}
                vendorColor={o.color}
              />
            </div>
          );
        })}
      </div>

      {/* ── Navigation ── */}
      <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between",
        padding:"16px 0", borderTop:"1px solid var(--color-border)", gap:12 }}>
        <button
          className="btn btn-outline"
          onClick={() => goTo(Math.max(0, safeIdx - 1))}
          disabled={safeIdx === 0}
          style={{ minWidth:130 }}
        >
          ← Précédente
        </button>

        <div style={{ display:"flex", gap:4, alignItems:"center", flexWrap:"wrap", justifyContent:"center" }}>
          {winStart > 0 && <span style={{ fontSize:11, color:"var(--text-muted)" }}>…</span>}
          {jumpIdxs.map(idx => {
            const hasN  = Object.keys(currentGroup[idx].notes).length > 0;
            const isCur = idx === safeIdx;
            return (
              <button key={idx} onClick={() => goTo(idx)} style={{
                width:26, height:26, borderRadius:"50%",
                border: isCur ? "2px solid var(--color-primary)" : "1px solid var(--color-border)",
                background: isCur ? "var(--color-primary)" : hasN ? "#dcfce7" : "var(--surface-subtle)",
                color: isCur ? "#fff" : hasN ? "#166534" : "var(--text-muted)",
                cursor:"pointer", fontSize:10, fontWeight: isCur ? 700 : 400,
                display:"flex", alignItems:"center", justifyContent:"center", flexShrink:0,
              }}>{idx + 1}</button>
            );
          })}
          {winEnd < total && <span style={{ fontSize:11, color:"var(--text-muted)" }}>…</span>}
        </div>

        <button
          className="btn btn-primary"
          onClick={() => {
            if (safeIdx < total - 1) {
              goTo(safeIdx + 1);
            } else {
              // Passer au critère suivant
              const nextIdx = critNames.indexOf(selectedCrit) + 1;
              if (nextIdx < critNames.length) selectCrit(critNames[nextIdx]);
            }
          }}
          disabled={safeIdx === total - 1 && critNames.indexOf(selectedCrit) === critNames.length - 1}
          style={{ minWidth:130 }}
        >
          {safeIdx < total - 1 ? "Suivante →" : "Catégorie suivante →"}
        </button>
      </div>
    </div>
  );
}

// SECTION TAB

function SectionTab({ section, data, onSetNote }) {
  const [view, setView] = useState("notation");
  const { offres, colors, criteres, fournisseurs } = data;

  const offresNotes = offres
    .filter(o => section.scoreParOffre[o.equipement] != null)
    .map(o => ({ equipement:o.equipement, fournisseur:o.fournisseur, score:section.scoreParOffre[o.equipement], color:colors[o.fournisseur]||"#64748b" }))
    .sort((a,b) => (b.score||0) - (a.score||0));

  const sectionCriteres = criteres.filter(c => c.axe === section.axe);
  const notedCriteres   = sectionCriteres.filter(c => Object.values(c.notes).some(v => typeof v === "number"));

  const critMoyData = notedCriteres.slice(0, 30).map(c => {
    const vals = Object.values(c.notes).filter(v => typeof v === "number");
    const moy  = vals.length ? parseFloat((vals.reduce((a,b)=>a+b,0)/vals.length).toFixed(2)) : 0;
    const short = c.question.length > 50 ? c.question.slice(0,50)+"…" : c.question;
    return { question:short, questionFull:c.question, moyenne:moy, methodologie:c.methodologie };
  });

  const moyenne = useMemo(() => {
    const vals = offresNotes.map(o => o.score).filter(v => v != null);
    return vals.length ? (vals.reduce((a,b)=>a+b,0)/vals.length).toFixed(2) : "-";
  }, [offresNotes]);

  return (
    <div>
      {/* KPIs */}
      <div style={{ display:"grid", gridTemplateColumns:"repeat(4,1fr)", gap:12, marginBottom:20 }}>
        {[
          { label:"Moyenne section", value:moyenne, sub:"sur 5", vc:scoreColor(parseFloat(moyenne)) },
          { label:"Poids", value:section.poids+"%", sub:"du score total", vc:"var(--color-primary)" },
          { label:"Meilleure offre", value:offresNotes[0]?.equipement||"—", sub:offresNotes[0]?.fournisseur||"", vc:colors[offresNotes[0]?.fournisseur]||"var(--text-primary)" },
          { label:"Questions", value:sectionCriteres.length, sub:notedCriteres.length+" notées", vc:"var(--text-primary)" },
        ].map((kpi, i) => (
          <div key={i} style={{ background:"var(--surface-subtle)", border:"1px solid var(--color-border)", borderRadius:"var(--radius-lg)", padding:"12px 14px" }}>
            <p style={{ color:"var(--text-muted)", fontSize:10, fontWeight:600, textTransform:"uppercase", letterSpacing:1, marginBottom:4 }}>{kpi.label}</p>
            <p style={{ fontSize:i===0||i===1?24:14, fontWeight:800, color:kpi.vc, lineHeight:1.1 }}>{kpi.value}</p>
            <p style={{ color:"var(--text-muted)", fontSize:10, marginTop:3 }}>{kpi.sub}</p>
          </div>
        ))}
      </div>

      {/* Tabs */}
      <div className="tabs" style={{ marginBottom:20 }}>
        {[
          ["notation","Notation / Réponses"],
          ["graphique","Scores offres"],
          ["criteres","Graphique critères"],
          ["tableau","Tableau synthèse"],
        ].map(([v,label]) => (
          <div key={v} className={"tab"+(view===v?" active":"")} onClick={() => setView(v)}>{label}</div>
        ))}
      </div>

      {view === "notation" && (
        sectionCriteres.length === 0
          ? <p style={{ color:"var(--text-muted)", fontSize:13, padding:"20px 0" }}>Aucun critère disponible.</p>
          : <StepNotationView criteres={sectionCriteres} offresNotes={offresNotes} section={section} onSetNote={onSetNote} />
      )}

      {view === "graphique" && (
        <div>
          <p style={{ color:"var(--text-muted)", fontSize:12, marginBottom:12 }}>Score /5 par offre &mdash; {section.name} ({section.poids}%)</p>
          <ResponsiveContainer width="100%" height={offresNotes.length*44+40}>
            <BarChart data={offresNotes} layout="vertical" margin={{ left:20, right:70, top:4, bottom:4 }}>
              <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="#f1f5f9" />
              <XAxis type="number" domain={[0,5]} tickCount={6} tick={{ fontSize:11, fill:"#94a3b8" }} axisLine={false} tickLine={false} />
              <YAxis type="category" dataKey="equipement" width={160} tick={{ fontSize:12, fill:"#334155", fontWeight:600 }} axisLine={false} tickLine={false} />
              <Tooltip content={<CustomTooltip />} cursor={{ fill:"#f1f5f9" }} />
              <Bar dataKey="score" radius={[0,6,6,0]} maxBarSize={28}
                label={{ position:"right", formatter:v=>v?.toFixed(3), fontSize:11, fill:"#64748b", fontWeight:700 }}>
                {offresNotes.map((e,i) => <Cell key={i} fill={e.color} />)}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
          <div style={{ display:"flex", flexWrap:"wrap", gap:10, marginTop:16, paddingTop:12, borderTop:"1px solid var(--color-border-subtle)" }}>
            {fournisseurs.map(f => (
              <div key={f} style={{ display:"flex", alignItems:"center", gap:6 }}>
                <div style={{ width:10, height:10, borderRadius:2, background:colors[f] }} />
                <span style={{ fontSize:11, color:"var(--text-tertiary)", fontWeight:600 }}>{f}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {view === "criteres" && (
        critMoyData.length === 0
          ? <p style={{ color:"var(--text-muted)", fontSize:13, padding:"20px 0" }}>Aucune note disponible.</p>
          : <div>
              <p style={{ color:"var(--text-muted)", fontSize:12, marginBottom:12 }}>Note moyenne par critère (toutes offres)</p>
              <ResponsiveContainer width="100%" height={critMoyData.length*46+40}>
                <BarChart data={critMoyData} layout="vertical" margin={{ left:20, right:60, top:4, bottom:4 }}>
                  <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="#f1f5f9" />
                  <XAxis type="number" domain={[0,5]} tickCount={6} tick={{ fontSize:11, fill:"#94a3b8" }} axisLine={false} tickLine={false} />
                  <YAxis type="category" dataKey="question" width={300} tick={{ fontSize:10, fill:"#334155" }} axisLine={false} tickLine={false} />
                  <Tooltip content={({ active, payload, label }) => {
                    if (!active||!payload?.length) return null;
                    const d = critMoyData.find(c=>c.question===label);
                    return (
                      <div style={{ background:"#1e293b", border:"1px solid #334155", borderRadius:8, padding:"10px 14px", maxWidth:300 }}>
                        <p style={{ color:"#f1f5f9", fontSize:12, fontWeight:600, marginBottom:4 }}>{d?.questionFull}</p>
                        {d?.methodologie && <p style={{ color:"#94a3b8", fontSize:10, marginBottom:6 }}>{d.methodologie}</p>}
                        <p style={{ color:"#f1f5f9", fontSize:14, fontWeight:700 }}>{payload[0].value?.toFixed(2)} / 5</p>
                      </div>
                    );
                  }} cursor={{ fill:"#f1f5f9" }} />
                  <Bar dataKey="moyenne" radius={[0,6,6,0]} maxBarSize={28}
                    label={{ position:"right", formatter:v=>v?.toFixed(2), fontSize:11, fill:"#64748b", fontWeight:700 }}>
                    {critMoyData.map((e,i) => <Cell key={i} fill={scoreColor(e.moyenne)} />)}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
      )}

      {view === "tableau" && (
        notedCriteres.length === 0
          ? <p style={{ color:"var(--text-muted)", fontSize:13, padding:"20px 0" }}>Aucune note disponible.</p>
          : (() => {
              // Group by critère then sous-critère
              const groups = {};
              for (const c of notedCriteres) {
                const crit = c.critere || "Général";
                if (!groups[crit]) groups[crit] = {};
                const sub = c.sousCritere || "";
                if (!groups[crit][sub]) groups[crit][sub] = [];
                groups[crit][sub].push(c);
              }
              return (
                <div className="table-container">
                  <table>
                    <thead>
                      <tr>
                        <th style={{ minWidth:200 }}>Critère / Question</th>
                        {offresNotes.map(o => (
                          <th key={o.equipement} className="td-center" style={{ color:o.color, fontSize:11, whiteSpace:"nowrap" }}>{o.equipement}</th>
                        ))}
                        <th className="td-center" style={{ background:"#f0f4ff", minWidth:60 }}>Moy.</th>
                      </tr>
                    </thead>
                    <tbody>
                      {Object.entries(groups).map(([crit, subGroups]) => (
                        <React.Fragment key={"crit-"+crit}>
                          <tr style={{ background:"#dbeafe" }}>
                            <td colSpan={offresNotes.length + 2} style={{ fontWeight:800, fontSize:13, color:"#1d4ed8", padding:"8px 14px", borderLeft:"4px solid #2563eb" }}>
                              {crit}
                            </td>
                          </tr>
                          {Object.entries(subGroups).map(([sub, rows]) => (
                            <React.Fragment key={"sub-"+sub}>
                              {sub && (
                                <tr style={{ background:"#eff6ff" }}>
                                  <td colSpan={offresNotes.length + 2} style={{ fontWeight:600, fontSize:11, color:"var(--text-secondary)", padding:"5px 14px 5px 28px", borderLeft:"4px solid #93c5fd" }}>
                                    {sub}
                                  </td>
                                </tr>
                              )}
                              {rows.map((c, i) => {
                                const nv  = offresNotes.map(o=>c.notes[o.equipement]).filter(v=>typeof v === "number");
                                const moy = nv.length ? nv.reduce((a,b)=>a+b,0)/nv.length : null;
                                return (
                                  <tr key={i}>
                                    <td style={{ paddingLeft: sub ? 28 : 14 }}>
                                      <div style={{ fontWeight:500, fontSize:12, color:"var(--text-primary)" }}>{c.question}</div>
                                      {c.methodologie && <div style={{ fontSize:10, color:"var(--text-muted)", marginTop:2, fontStyle:"italic" }}>{c.methodologie}</div>}
                                    </td>
                                    {offresNotes.map(o => {
                                      const n = c.notes[o.equipement];
                                      return (
                                        <td key={o.equipement} className="td-center">
                                          {typeof n === "number"
                                            ? <span className="score-chip" style={{ ...scoreBg(n), fontWeight:700, fontSize:12 }}>{n}</span>
                                            : n === "skip"
                                              ? <span style={{ fontSize:10, color:"#94a3b8", background:"#f1f5f9", padding:"2px 6px", borderRadius:4 }}>N/A</span>
                                              : <span style={{ color:"#cbd5e1",fontSize:11 }}>&mdash;</span>
                                          }
                                        </td>
                                      );
                                    })}
                                    <td className="td-center" style={{ background:"#f0f4ff" }}>
                                      {moy != null && <span style={{ fontWeight:800, fontSize:12, color:scoreColor(moy) }}>{moy.toFixed(2)}</span>}
                                    </td>
                                  </tr>
                                );
                              })}
                            </React.Fragment>
                          ))}
                        </React.Fragment>
                      ))}
                      <tr style={{ borderTop:"2px solid var(--color-border)", background:"var(--surface-subtle)" }}>
                        <td style={{ fontWeight:800, color:"var(--text-primary)", fontSize:13 }}>Score section /5</td>
                        {offresNotes.map(o => (
                          <td key={o.equipement} className="td-center">
                            <span style={{ fontWeight:800, fontSize:14, color:scoreColor(o.score) }}>{o.score?.toFixed(3)}</span>
                          </td>
                        ))}
                        <td className="td-center" style={{ background:"#e8edff" }}>
                          <span style={{ fontWeight:800, fontSize:14, color:"var(--color-primary)" }}>{moyenne}</span>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              );
            })()
      )}
    </div>
  );
}

// TCO TAB

function TCOTab({ data }) {
  const { prixTCO, offres, colors } = data;
  if (!prixTCO.length) return <p style={{ color:"var(--text-muted)", fontSize:13, padding:"20px 0" }}>Données financières non disponibles.</p>;

  const equipements = Object.keys(prixTCO[0].values).filter(eq => offres.find(o => o.equipement === eq));

  const formatVal = v => {
    if (v == null || v === "") return "—";
    if (typeof v === "number") {
      if (v > 10000) return new Intl.NumberFormat("fr-FR").format(Math.round(v)) + " €";
      if (v < 1 && v > 0) return (v * 100).toFixed(1) + " %";
      return v.toFixed ? v.toFixed(2) : String(v);
    }
    return String(v);
  };

  const prixRow = prixTCO.find(r => r.indicateur.toLowerCase().includes("prix unitaire") || r.indicateur.toLowerCase().includes("prix"));
  const chartData = prixRow ? equipements.map(eq => ({
    equipement: eq,
    prix: parseFloat(prixRow.values[eq]) || 0,
    color: colors[offres.find(o=>o.equipement===eq)?.fournisseur] || "#64748b",
  })).sort((a,b) => a.prix - b.prix) : [];

  return (
    <div>
      {chartData.length > 0 && (
        <div style={{ marginBottom:28 }}>
          <p style={{ fontWeight:700, fontSize:13, color:"var(--text-primary)", marginBottom:12 }}>
            Comparaison &mdash; {prixRow?.indicateur}
          </p>
          <ResponsiveContainer width="100%" height={chartData.length*44+40}>
            <BarChart data={chartData} layout="vertical" margin={{ left:20, right:100, top:4, bottom:4 }}>
              <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="#f1f5f9" />
              <XAxis type="number" tick={{ fontSize:10, fill:"#94a3b8" }} axisLine={false} tickLine={false}
                tickFormatter={v => new Intl.NumberFormat("fr-FR",{notation:"compact"}).format(v)+" €"} />
              <YAxis type="category" dataKey="equipement" width={155} tick={{ fontSize:12, fill:"#334155", fontWeight:600 }} axisLine={false} tickLine={false} />
              <Tooltip content={({ active, payload, label }) => {
                if (!active||!payload?.length) return null;
                return (
                  <div style={{ background:"#1e293b", border:"1px solid #334155", borderRadius:8, padding:"10px 14px" }}>
                    <p style={{ color:"#94a3b8", fontSize:11, marginBottom:4 }}>{label}</p>
                    <p style={{ color:"#f1f5f9", fontSize:13, fontWeight:700 }}>{formatVal(payload[0].value)}</p>
                  </div>
                );
              }} cursor={{ fill:"#f1f5f9" }} />
              <Bar dataKey="prix" radius={[0,6,6,0]} maxBarSize={28}
                label={{ position:"right", formatter:v=>new Intl.NumberFormat("fr-FR",{notation:"compact"}).format(v)+" €", fontSize:11, fill:"#64748b" }}>
                {chartData.map((e,i) => <Cell key={i} fill={e.color} />)}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
      <div className="table-container">
        <table>
          <thead>
            <tr>
              <th style={{ minWidth:220 }}>Indicateur</th>
              {equipements.map(eq => {
                const o = offres.find(o=>o.equipement===eq);
                return <th key={eq} className="td-center" style={{ color:colors[o?.fournisseur]||"var(--text-secondary)", fontSize:11, whiteSpace:"nowrap" }}>{eq}</th>;
              })}
            </tr>
          </thead>
          <tbody>
            {prixTCO.map((row, i) => (
              <tr key={i} style={{ background: i%2===0?"#fff":"var(--surface-subtle)" }}>
                <td style={{ fontWeight:600, fontSize:12 }}>{row.indicateur}</td>
                {equipements.map(eq => (
                  <td key={eq} className="td-center" style={{ fontWeight: 500, fontSize:12 }}>
                    {formatVal(row.values[eq])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ─── Onglet Annuaire ──────────────────────────────────────────────────────────

function StatusBadge({ value, tooltip, isLot }) {
  const v = (value || '').toString();
  const vl = v.toLowerCase();
  const isX = vl === 'x';
  const isPartiel = vl.startsWith('partiel');
  const isVide = vl === 'vide';
  const isNonFourni = vl === 'non fourni' || vl === '';

  let label, bg, color, dot;
  if (isX) { label = '✓'; bg = '#ecfdf5'; color = '#047857'; dot = '#10b981'; }
  else if (isPartiel) {
    const m = v.match(/(\d+)\/(\d+)/);
    label = m ? `${m[1]}/${m[2]}` : 'Partiel';
    bg = '#fffbeb'; color = '#b45309'; dot = '#f59e0b';
  } else if (isVide) { label = '○'; bg = '#fef2f2'; color = '#b91c1c'; dot = '#ef4444'; }
  else { label = '—'; bg = '#f9fafb'; color = '#9ca3af'; dot = '#d1d5db'; }

  return (
    <div title={tooltip} style={{
      display: 'inline-flex', alignItems: 'center', gap: 6,
      padding: '3px 7px', borderRadius: 999,
      background: bg, color, fontSize: 11, fontWeight: 600,
      whiteSpace: 'nowrap', border: `1px solid ${dot}33`,
    }}>
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: dot }} />
      {label}
    </div>
  );
}

function AnnuaireTab({ annuaire, edits, setCell, config }) {
  const { docLabels } = config;
  const [filter, setFilter] = useState('');
  const [refCQ, setRefCQ] = useState(null);   // { fileName, comparison }
  const [cqLoading, setCqLoading] = useState(false);
  const [visibleRows, setVisibleRows] = useState(25);
  const [showCoord, setShowCoord] = useState(false); // coordonnées détaillées (5 colonnes éditables)

  // Groupes de colonnes pour affichage compact
  const COL_GROUPS = [
    { key: 'lots', label: 'Lots', match: l => /^(Lot |Lots positionnés|AE Lot)/i.test(l) },
    { key: 'offre', label: 'Offre technique', match: l => ['QT', 'BPU', 'Optim. Tarifaire', 'BPU Chiffrage', 'Mémoire technique', 'Brochures commerciales', 'Certificats de visites', 'Contrat maintenance', 'Rétroplanning'].includes(l) },
    { key: 'rse', label: 'RSE / Qualité', match: l => ['Questionnaire RSE', 'Documentation politique RSE', 'Liste de références', 'Management qualité', 'Modules de formation', 'Matériovigilance', 'Cybersécurité'].includes(l) },
    { key: 'admin', label: 'Administratif', match: l => ['CCAP signé', 'CCTP signé', 'RC signé', 'Complément CCAP', 'DC1', 'DC2', 'DUME', 'Délégation de pouvoir', 'ATTRI1 / Acte Engagement', 'Engagement confidentialité', 'Attestation fiscale', 'Attestation sociale', 'Attestation assurance', 'Critères économiques', 'Marquage CE', 'Certifications ISO', 'KBIS', 'RIB', 'Partenariat'].includes(l) },
    { key: 'contact', label: 'Contacts', match: l => l === 'Fiche Contacts' },
  ];
  const [visibleGroups, setVisibleGroups] = useState(() => {
    // Par défaut : lots + offre visible, le reste masqué
    return { lots: true, offre: true, rse: false, admin: false, contact: true };
  });
  const toggleGroup = (key) => setVisibleGroups(g => ({ ...g, [key]: !g[key] }));

  // Filtre les colonnes visibles
  const visibleDocLabels = docLabels.filter(l => {
    for (const g of COL_GROUPS) {
      if (g.match(l)) return visibleGroups[g.key];
    }
    return true; // colonnes non groupées toujours visibles
  });
  const allRows = annuaire.map((row, i) => ({ ...row, ...(edits[i] || {}), _idx: i }));
  const rows = filter
    ? allRows.filter(r => (r['Nom fournisseur'] || '').toLowerCase().includes(filter.toLowerCase()))
    : allRows;

  if (!allRows.length) return (
    <div className="empty-state" style={{ padding: 60 }}>
      <div className="empty-title" style={{ fontSize: 18, fontWeight: 600 }}>Aucune donnée</div>
      <div className="empty-sub" style={{ marginTop: 8, color: '#6b7280' }}>
        Sélectionnez le dossier de l&apos;AO et cliquez sur Analyser.
      </div>
    </div>
  );

  // Stats globales
  const totalSups = allRows.length;
  const lotCols = docLabels.filter(l => /lot/i.test(l));
  const completeSups = allRows.filter(r => lotCols.some(l => (r[l] || '').toLowerCase() === 'x')).length;
  const withContact = allRows.filter(r => r.MAIL || r.TEL).length;

  return (
    <div className="fade-in">
      {/* KPI cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginBottom: 16 }}>
        <KpiCard label="Fournisseurs" value={totalSups} accent="#6366f1" />
        <KpiCard label="Avec lot positionné" value={`${completeSups}/${totalSups}`} accent="#10b981" />
        <KpiCard label="Avec contact renseigné" value={`${withContact}/${totalSups}`} accent="#f59e0b" />
        <KpiCard label="Lots détectés" value={lotCols.length} accent="#ec4899" />
      </div>

      {/* Toolbar */}
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginBottom: 12, flexWrap: 'wrap' }}>
        <input
          type="text"
          placeholder="Rechercher un fournisseur…"
          value={filter}
          onChange={e => setFilter(e.target.value)}
          style={{
            flex: 1, maxWidth: 320, padding: '8px 14px', fontSize: 13,
            border: '1px solid #e5e7eb', borderRadius: 8, background: '#fff',
            outline: 'none', transition: 'border-color 0.15s',
          }}
          onFocus={e => e.target.style.borderColor = '#6366f1'}
          onBlur={e => e.target.style.borderColor = '#e5e7eb'}
        />
        <span style={{ fontSize: 12, color: '#6b7280' }}>
          {rows.length} affiché{rows.length > 1 ? 's' : ''} sur {totalSups}
        </span>
        {/* Toggle groupes de colonnes */}
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          {COL_GROUPS.map(g => {
            const count = docLabels.filter(g.match).length;
            if (!count) return null;
            const active = visibleGroups[g.key];
            return (
              <button key={g.key}
                onClick={() => toggleGroup(g.key)}
                style={{
                  padding: '3px 8px', borderRadius: 6, fontSize: 11, fontWeight: 500,
                  border: active ? '1px solid #3b82f6' : '1px solid #d1d5db',
                  background: active ? '#eff6ff' : '#f9fafb',
                  color: active ? '#1d4ed8' : '#6b7280',
                  cursor: 'pointer', fontFamily: 'inherit',
                }}>
                {active ? '●' : '○'} {g.label} ({count})
              </button>
            );
          })}
        </div>
        <button className="btn btn-outline btn-sm" style={{ marginLeft: 'auto' }} onClick={() => setShowCoord(v => !v)}>
          {showCoord ? 'Masquer les coordonnées' : 'Modifier les coordonnées'}
        </button>
        <button
          className="btn btn-outline btn-sm"
          onClick={() => {
            const contactCols = ['PRENOM', 'NOM', 'FONCTION', 'TEL', 'MAIL'];
            const headers = ['Nom fournisseur', ...docLabels, ...contactCols];
            const data = allRows.map(r => headers.map(h => r[h] || ''));
            const ws = XLSX.utils.aoa_to_sheet([headers, ...data]);
            // Largeur des colonnes
            ws['!cols'] = headers.map((h, i) => ({ wch: i === 0 ? 28 : h.length > 12 ? h.length + 2 : 14 }));
            const wb = XLSX.utils.book_new();
            XLSX.utils.book_append_sheet(wb, ws, 'Annuaire');
            XLSX.writeFile(wb, 'annuaire_fournisseurs.xlsx');
          }}
        >
          Exporter Excel
        </button>
        <button
          className="btn btn-outline btn-sm"
          disabled={cqLoading || !allRows.length}
          onClick={async () => {
            try {
              setCqLoading(true);
              const [fh] = await window.showOpenFilePicker({
                types: [{ description: 'Excel', accept: { 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx', '.xls'] } }],
              });
              const file = await fh.getFile();
              const buf = await file.arrayBuffer();
              const wb = XLSX.read(buf, { type: 'array' });
              const { parseReferenceFile, compareAnnuaireWithRef } = await import('../../utils/analyseFolder.js');
              const { refData } = parseReferenceFile(wb);
              const comparison = compareAnnuaireWithRef(allRows, refData, docLabels);
              setRefCQ({ fileName: file.name, comparison });
            } catch (e) {
              if (e.name !== 'AbortError') console.error('CQ import error:', e);
            }
            setCqLoading(false);
          }}
        >
          {cqLoading ? 'Chargement...' : 'Importer réf. CQ'}
        </button>
      </div>

      {/* CQ Results */}
      {refCQ && (
        <div style={{ marginBottom: 16, borderRadius: 12, overflow: 'hidden', border: '1px solid #e5e7eb' }}>
          <div style={{
            padding: '12px 16px', display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap',
            background: refCQ.comparison.accuracy >= 90 ? '#f0fdf4' : refCQ.comparison.accuracy >= 70 ? '#fffbeb' : '#fef2f2',
          }}>
            <div>
              <span style={{
                fontSize: 24, fontWeight: 700,
                color: refCQ.comparison.accuracy >= 90 ? '#16a34a' : refCQ.comparison.accuracy >= 70 ? '#d97706' : '#dc2626',
              }}>
                {refCQ.comparison.accuracy}%
              </span>
              <span style={{ fontSize: 13, color: '#6b7280', marginLeft: 8 }}>
                de précision ({refCQ.comparison.matches}/{refCQ.comparison.total} concordances)
              </span>
            </div>
            <span style={{ fontSize: 12, color: '#9ca3af' }}>Réf: {refCQ.fileName}</span>
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
              <button className="btn btn-outline btn-sm" style={{ fontSize: 11 }}
                onClick={async () => {
                  const { default: jsPDF } = await import('jspdf');
                  const doc = new jsPDF({ orientation: 'landscape' });
                  const cq = refCQ.comparison;
                  const now = new Date().toLocaleDateString('fr-FR', { day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit' });

                  // Header
                  doc.setFillColor(0, 30, 69);
                  doc.rect(0, 0, 297, 28, 'F');
                  doc.setTextColor(255, 255, 255);
                  doc.setFontSize(16);
                  doc.text('Rapport de Contrôle Qualité — Annuaire Fournisseurs', 14, 14);
                  doc.setFontSize(9);
                  doc.text('Généré le ' + now + '  |  Référence : ' + refCQ.fileName, 14, 22);

                  // Score
                  let y = 38;
                  const scoreColor = cq.accuracy >= 90 ? [22,163,74] : cq.accuracy >= 70 ? [217,119,6] : [220,38,38];
                  doc.setTextColor(...scoreColor);
                  doc.setFontSize(28);
                  doc.text(cq.accuracy + '%', 14, y);
                  doc.setFontSize(11);
                  doc.setTextColor(100, 100, 100);
                  doc.text('de précision  (' + cq.matches + ' concordances / ' + cq.total + ' vérifications)', 42, y - 2);
                  doc.setFontSize(10);
                  doc.text(cq.mismatches + ' divergence' + (cq.mismatches > 1 ? 's' : '') + ' détectée' + (cq.mismatches > 1 ? 's' : ''), 42, y + 5);

                  // Divergences détaillées avec diagnostic
                  if (cq.details.length > 0) {
                    y += 18;
                    doc.setFontSize(12);
                    doc.setTextColor(0, 0, 0);
                    doc.text('Détail des divergences avec diagnostic', 14, y);
                    y += 10;

                    for (let di = 0; di < cq.details.length; di++) {
                      const d = cq.details[di];
                      const blockH = d.diag ? 42 : 14;
                      if (y + blockH > 195) { doc.addPage(); y = 20; }

                      // Divergence header bar
                      const barColor = d.type === 'Faux positif' ? [254, 243, 199] : [254, 226, 226];
                      const textColor = d.type === 'Faux positif' ? [146, 64, 14] : [153, 27, 27];
                      doc.setFillColor(...barColor);
                      doc.rect(12, y - 4, 273, 8, 'F');
                      doc.setFontSize(8);
                      doc.setFont(undefined, 'bold');
                      doc.setTextColor(...textColor);
                      doc.text((di + 1) + '. ' + d.type, 14, y);
                      doc.setTextColor(55, 65, 81);
                      doc.text(String(d.supplier || ''), 54, y);
                      doc.setFont(undefined, 'normal');
                      doc.text('Scan: ' + String(d.piece || '') + ' = ' + String(d.scanValue || ''), 120, y);
                      doc.setTextColor(120, 120, 120);
                      doc.text('Réf: ' + String(d.refPiece || '').substring(0, 35) + ' = ' + String(d.refValue || ''), 200, y);
                      y += 10;

                      // Diagnostic block
                      if (d.diag) {
                        doc.setFillColor(248, 250, 252);
                        doc.rect(14, y - 4, 269, 30, 'F');
                        doc.setDrawColor(226, 232, 240);
                        doc.rect(14, y - 4, 269, 30, 'S');
                        doc.setFontSize(6.5);

                        doc.setTextColor(100, 116, 139);
                        doc.setFont(undefined, 'bold');
                        doc.text('Règle utilisée:', 16, y);
                        doc.setFont(undefined, 'normal');
                        doc.setTextColor(30, 41, 59);
                        doc.text(String(d.diag.rule || ''), 48, y);
                        y += 4.5;

                        doc.setTextColor(100, 116, 139);
                        doc.setFont(undefined, 'bold');
                        doc.text('Keywords:', 16, y);
                        doc.setFont(undefined, 'normal');
                        doc.setTextColor(30, 41, 59);
                        doc.text(String(d.diag.keywords || '').substring(0, 120), 40, y);
                        y += 4.5;

                        if (d.diag.extensions) {
                          doc.setTextColor(100, 116, 139);
                          doc.setFont(undefined, 'bold');
                          doc.text('Extensions:', 16, y);
                          doc.setFont(undefined, 'normal');
                          doc.text(d.diag.extensions, 42, y);
                          doc.setFont(undefined, 'bold');
                          doc.text('Exclusions:', 80, y);
                          doc.setFont(undefined, 'normal');
                          doc.text(String(d.diag.excludeKw || 'aucun'), 104, y);
                        }
                        if (d.diag.scanCols) {
                          doc.setTextColor(100, 116, 139);
                          doc.setFont(undefined, 'bold');
                          doc.text('Colonnes scan:', 16, y);
                          doc.setFont(undefined, 'normal');
                          doc.text(String(d.diag.scanCols), 50, y);
                        }
                        y += 4.5;

                        doc.setTextColor(100, 116, 139);
                        doc.setFont(undefined, 'bold');
                        doc.text('Mapping CQ:', 16, y);
                        doc.setFont(undefined, 'normal');
                        doc.text(String(d.diag.mapping || '').substring(0, 100), 44, y);
                        y += 4.5;

                        if (d.diag.refAllCols) {
                          doc.setTextColor(100, 116, 139);
                          doc.setFont(undefined, 'bold');
                          doc.text('Colonnes réf:', 16, y);
                          doc.setFont(undefined, 'normal');
                          doc.text(String(d.diag.refAllCols).substring(0, 120), 46, y);
                          y += 4.5;
                        }

                        doc.setTextColor(13, 90, 167);
                        doc.setFont(undefined, 'italic');
                        doc.text('→ ' + String(d.diag.hint || '').substring(0, 130), 16, y);
                        doc.setFont(undefined, 'normal');
                        y += 8;
                      } else {
                        y += 4;
                      }
                    }
                  }

                  // Summary per supplier
                  y += 10;
                  if (y > 170) { doc.addPage(); y = 20; }
                  doc.setFontSize(12);
                  doc.setTextColor(0, 0, 0);
                  doc.text('Résumé par fournisseur', 14, y);
                  y += 8;

                  // Group divergences by supplier
                  const bySup = {};
                  for (const d of cq.details) {
                    if (!bySup[d.supplier]) bySup[d.supplier] = { fp: 0, nd: 0 };
                    if (d.type === 'Faux positif') bySup[d.supplier].fp++;
                    else bySup[d.supplier].nd++;
                  }

                  doc.setFontSize(8);
                  const supEntries = Object.entries(bySup).sort((a, b) => (b[1].fp + b[1].nd) - (a[1].fp + a[1].nd));
                  if (supEntries.length === 0) {
                    doc.setTextColor(22, 163, 74);
                    doc.text('Aucune divergence — tous les fournisseurs sont conformes.', 14, y);
                  } else {
                    for (const [sup, counts] of supEntries) {
                      if (y > 190) { doc.addPage(); y = 20; }
                      doc.setTextColor(55, 65, 81);
                      doc.text(sup + ' : ', 14, y);
                      const parts = [];
                      if (counts.nd > 0) parts.push(counts.nd + ' non détecté' + (counts.nd > 1 ? 's' : ''));
                      if (counts.fp > 0) parts.push(counts.fp + ' faux positif' + (counts.fp > 1 ? 's' : ''));
                      doc.setTextColor(153, 27, 27);
                      doc.text(parts.join(', '), 14 + doc.getTextWidth(sup + ' : '), y);
                      y += 5;
                    }
                  }

                  // Footer
                  const pageCount = doc.internal.getNumberOfPages();
                  for (let p = 1; p <= pageCount; p++) {
                    doc.setPage(p);
                    doc.setFontSize(7);
                    doc.setTextColor(180, 180, 180);
                    doc.text('UNICANCER — Gestion des Marchés — CQ Annuaire — Page ' + p + '/' + pageCount, 14, 205);
                  }

                  doc.save('rapport_cq_annuaire.pdf');
                }}
              >
                Exporter PDF
              </button>
              <button className="btn btn-outline btn-sm" style={{ fontSize: 11 }}
                onClick={() => setRefCQ(null)}>Fermer</button>
            </div>
          </div>
          {refCQ.comparison.details.length > 0 && (
            <div style={{ maxHeight: 200, overflowY: 'auto', padding: '8px 16px', background: '#fff' }}>
              <table style={{ width: '100%', fontSize: 12, borderCollapse: 'collapse' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid #e5e7eb', color: '#6b7280', fontWeight: 600 }}>
                    <td style={{ padding: '4px 8px' }}>Type</td>
                    <td style={{ padding: '4px 8px' }}>Fournisseur</td>
                    <td style={{ padding: '4px 8px' }}>Pièce (scan)</td>
                    <td style={{ padding: '4px 8px' }}>Pièce (réf)</td>
                    <td style={{ padding: '4px 8px' }}>Scan</td>
                    <td style={{ padding: '4px 8px' }}>Réf</td>
                  </tr>
                </thead>
                <tbody>
                  {refCQ.comparison.details.map((d, i) => (
                    <tr key={i} style={{ borderBottom: '1px solid #f3f4f6' }}>
                      <td style={{ padding: '4px 8px' }}>
                        <span style={{
                          padding: '1px 6px', borderRadius: 4, fontSize: 10, fontWeight: 600,
                          background: d.type === 'Faux positif' ? '#fef3c7' : '#fee2e2',
                          color: d.type === 'Faux positif' ? '#92400e' : '#991b1b',
                        }}>{d.type}</span>
                      </td>
                      <td style={{ padding: '4px 8px', fontWeight: 500 }}>{d.supplier}</td>
                      <td style={{ padding: '4px 8px' }}>{d.piece}</td>
                      <td style={{ padding: '4px 8px', color: '#9ca3af' }}>{d.refPiece}</td>
                      <td style={{ padding: '4px 8px' }}>{d.scanValue}</td>
                      <td style={{ padding: '4px 8px' }}>{d.refValue}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Table */}
      <div style={{
        background: '#fff', borderRadius: 12, overflow: 'hidden',
        border: '1px solid #e5e7eb', boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
      }}>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'separate', borderSpacing: 0, fontSize: 13 }}>
            <thead>
              <tr lang="fr" style={{ background: '#111827' }}>
                <th style={thStyle({ left: true, sticky: true })}>Fournisseur</th>
                {visibleDocLabels.map(l => (
                  <th key={l} style={thStyle({ center: true })}>
                    {l === 'Lots positionnés' ? 'Lots'
                       : l.replace(/^AE Lot /, 'Acte eng. lot ').replace('Questionnaire RSE', 'RSE')
                          .replace('Optim. Tarifaire', 'Optim').replace('BPU Chiffrage', 'Chiffrage')}
                  </th>
                ))}
                {showCoord ? <>
                  <th style={thStyle({ center: true, contact: true })}>Prénom</th>
                  <th style={thStyle({ center: true, contact: true })}>Nom</th>
                  <th style={thStyle({ center: true, contact: true })}>Fonction</th>
                  <th style={thStyle({ center: true, contact: true })}>Téléphone</th>
                  <th style={thStyle({ center: true, contact: true })}>Email</th>
                </> : <th style={thStyle({ left: true, contact: true })}>Contact</th>}
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, visibleRows).map((row, ri) => (
                <tr key={ri} style={{
                  borderTop: '1px solid #f3f4f6',
                  transition: 'background 0.1s',
                }}
                  onMouseEnter={e => e.currentTarget.style.background = '#fafbfc'}
                  onMouseLeave={e => e.currentTarget.style.background = ''}>
                  <td style={{
                    padding: '10px 12px', fontWeight: 600, fontSize: 13,
                    color: '#111827', position: 'sticky', left: 0, zIndex: 1,
                    background: '#fff', borderRight: '1px solid #f3f4f6', maxWidth: 170,
                  }}>
                    {row['Nom fournisseur']}
                  </td>
                  {visibleDocLabels.map(col => {
                    const v = row[col] || '';
                    const isLotsPos = col === 'Lots positionnés';
                    if (isLotsPos) {
                      return (
                        <td key={col} style={{
                          padding: '8px 6px', textAlign: 'center',
                          fontWeight: 600, fontSize: 12, color: v === '—' ? '#9ca3af' : '#1e40af',
                        }}>
                          {v}
                        </td>
                      );
                    }
                    const isLotCol = col.toLowerCase().includes('lot');
                    let tooltip;
                    if (isLotCol && row._lotStatus) {
                      const lm = col.match(/lot\s*(\d+)/i);
                      if (lm) {
                        const ls = row._lotStatus[parseInt(lm[1], 10)];
                        if (ls) {
                          tooltip = `${ls.filledLines}/${ls.totalLines} lignes`;
                          if (ls.missing?.length) tooltip += ` · Manquants : ${ls.missing.join(', ')}`;
                        }
                      }
                    }
                    return (
                      <td key={col} style={{ padding: '8px 6px', textAlign: 'center' }}>
                        <StatusBadge value={v} tooltip={tooltip} isLot={isLotCol} />
                      </td>
                    );
                  })}
                  {!showCoord && (
                    <td style={{ padding: '6px 10px', fontSize: 12, maxWidth: 200 }}>
                      {row.MAIL || row.TEL || row.NOM ? <>
                        <div style={{ fontWeight: 600, color: '#111827', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{[row.PRENOM, row.NOM].filter(Boolean).join(' ') || '—'}</div>
                        {row.MAIL && <a href={'mailto:' + row.MAIL} title={row.MAIL} style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{row.MAIL}</a>}
                      </> : <span style={{ color: '#9ca3af' }}>{row._contactPdfOnly ? 'Fiche en PDF — à saisir' : '—'}</span>}
                    </td>
                  )}
                  {showCoord && (() => {
                    const list = (row._contacts && row._contacts.length)
                      ? row._contacts
                      : [{ prenom: row.PRENOM, nom: row.NOM, fonction: row.FONCTION, tel: row.TEL, mail: row.MAIL }];
                    const fields = [
                      { key: 'prenom', col: 'PRENOM', w: 100 },
                      { key: 'nom', col: 'NOM', w: 100 },
                      { key: 'fonction', col: 'FONCTION', w: 160 },
                      { key: 'tel', col: 'TEL', w: 130 },
                      { key: 'mail', col: 'MAIL', w: 200 },
                    ];
                    return fields.map(f => (
                      <td key={f.col} style={{ padding: '6px 4px', verticalAlign: 'top' }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          {list.map((c, ci) => {
                            const v = c[f.key] || '';
                            const empty = !v;
                            const pdfOnly = empty && row._contactPdfOnly && ci === 0;
                            return (
                              <input
                                key={ci}
                                value={v}
                                onChange={e => {
                                  if (ci === 0) setCell(row._idx, f.col, e.target.value);
                                }}
                                readOnly={ci > 0}
                                title={pdfOnly ? 'Fiche Contacts en PDF — saisis manuellement' : undefined}
                                placeholder={pdfOnly ? '📄 à saisir' : '—'}
                                style={{
                                  width: f.w,
                                  padding: '6px 10px', fontSize: 12, borderRadius: 6,
                                  border: `1px solid ${empty ? (pdfOnly ? '#fde68a' : '#f3f4f6') : '#e5e7eb'}`,
                                  background: empty ? (pdfOnly ? '#fffbeb' : '#fafafa') : '#fff',
                                  color: empty ? (pdfOnly ? '#92400e' : '#9ca3af') : '#111827',
                                  outline: 'none', transition: 'all 0.15s',
                                }}
                              />
                            );
                          })}
                        </div>
                      </td>
                    ));
                  })()}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {rows.length > visibleRows && (
          <div style={{
            padding: '10px 16px', textAlign: 'center', borderTop: '1px solid #e5e7eb',
            background: '#f9fafb',
          }}>
            <button className="btn btn-outline btn-sm" style={{ fontSize: 12 }}
              onClick={() => setVisibleRows(v => v + 25)}>
              Voir plus ({rows.length - visibleRows} restants)
            </button>
            <button className="btn btn-outline btn-sm" style={{ fontSize: 12, marginLeft: 8 }}
              onClick={() => setVisibleRows(rows.length)}>
              Tout afficher
            </button>
          </div>
        )}
      </div>

      {/* Légende */}
      <div style={{ display: 'flex', gap: 16, marginTop: 12, fontSize: 11, color: '#6b7280', flexWrap: 'wrap' }}>
        <LegendDot color="#10b981" label="Fourni (lot : prix renseignés)" />
        <LegendDot color="#f59e0b" label="Partiel (lot : prix incomplets)" />
        <LegendDot color="#ef4444" label="Non rempli (lot : positionné mais prix non renseignés)" />
        <LegendDot color="#d1d5db" label="Non fourni / non positionné" />
      </div>
    </div>
  );
}

function thStyle({ left, center, contact, sticky }) {
  // En-tête sombre, une colonne bien délimitée par intitulé, texte qui passe à la ligne au lieu de déborder
  return {
    padding: '10px 8px',
    fontSize: 11.5,
    lineHeight: 1.3,
    minWidth: sticky ? 150 : 86,
    maxWidth: 130,
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
    hyphens: 'auto',
    verticalAlign: 'bottom',
    fontWeight: 700,
    color: '#fff',
    textAlign: left ? 'left' : center ? 'center' : 'left',
    borderRight: '1px solid #374151',
    borderBottom: '3px solid ' + (contact ? '#db2777' : '#f97316'),
    background: contact ? '#4a044e' : '#111827',
    position: sticky ? 'sticky' : undefined,
    left: sticky ? 0 : undefined,
    zIndex: sticky ? 2 : undefined,
  };
}

function KpiCard({ label, value, accent }) {
  return (
    <div style={{
      background: '#fff', borderRadius: 12, padding: '16px 18px',
      border: '1px solid #e5e7eb', position: 'relative', overflow: 'hidden',
    }}>
      <div style={{
        position: 'absolute', top: 0, left: 0, width: 4, height: '100%', background: accent,
      }} />
      <div style={{ fontSize: 11, color: '#6b7280', textTransform: 'uppercase', letterSpacing: '0.05em', fontWeight: 600 }}>
        {label}
      </div>
      <div style={{ fontSize: 26, fontWeight: 700, color: '#111827', marginTop: 4 }}>
        {value}
      </div>
    </div>
  );
}

function LegendDot({ color, label }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <span style={{ width: 8, height: 8, borderRadius: '50%', background: color }} />
      {label}
    </span>
  );
}

// ─── Onglet Compilation QT ────────────────────────────────────────────────────

function CompilationQTTab({ qtData, config, onCompile, compiling }) {
  const { lots = [] } = config;
  const [lotsSelected, setLotsSelected] = useState(lots.map(l => l.num));
  const hasQT = Object.keys(qtData).length > 0;

  return (
    <div className="fade-in">
      <div className="card" style={{ marginBottom:16 }}>
        <div className="card-header"><span className="card-title">Lots à compiler</span></div>
        <div className="card-body" style={{ display:"flex", gap:16, alignItems:"center", flexWrap:"wrap" }}>
          {lots.map(lot => (
            <label key={lot.num} style={{ display:"flex", alignItems:"center", gap:6, cursor:"pointer", fontSize:13 }}>
              <input type="checkbox" checked={lotsSelected.includes(lot.num)}
                onChange={e => setLotsSelected(s => e.target.checked ? [...s, lot.num].sort() : s.filter(l => l !== lot.num))} />
              {lot.label}
            </label>
          ))}
          <button className="btn btn-primary" style={{ marginLeft:8 }} onClick={() => onCompile(lotsSelected)}
            disabled={compiling || !lotsSelected.length}>
            {compiling ? 'Compilation\u2026' : 'Compiler les QT'}
          </button>
        </div>
      </div>

      {hasQT ? (
        <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(280px,1fr))", gap:12 }}>
          {Object.entries(qtData).map(([lot, { questions, supStatus }]) => (
            <div key={lot} className="card">
              <div className="card-header">
                <span className="card-title">LOT {lot}</span>
                <span style={{ fontSize:11, color:"var(--text-muted)", marginLeft:8 }}>{questions.length} questions</span>
              </div>
              <div className="card-body">
                {Object.entries(supStatus).map(([sup, { status, filled, total }]) => (
                  <div key={sup} style={{ display:"flex", justifyContent:"space-between", fontSize:12, padding:"4px 0", borderBottom:"1px solid var(--border)" }}>
                    <span style={{ fontWeight:500 }}>{sup}</span>
                    <span style={{ color: status === 'ok' ? '#15803d' : status === 'partial' ? '#d97706' : status === 'absent' ? '#dc2626' : '#64748b', fontWeight:600 }}>
                      {status === 'ok' ? 'Complet' : status === 'partial' ? 'Partiel' : status === 'absent' ? 'Absent' : 'Vide'}
                      {status !== 'absent' && <span style={{ fontWeight:400, fontSize:11, marginLeft:6, opacity:0.8 }}>({filled}/{total})</span>}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="empty-state">
          <div className="empty-title">Aucune compilation</div>
          <div className="empty-sub">Sélectionnez le dossier de l&apos;AO puis compilez.</div>
        </div>
      )}
    </div>
  );
}

// ─── Onglet Comparatif (BPU / Chiffrage / RSE) ───────────────────────────────

function ComparatifTab({ data, title, emptyMsg }) {
  if (!data || !Object.keys(data).length) {
    if (data?.compiled) {
      // RSE format : { compiled, supNames }
      return (
        <div className="fade-in">
          <div className="table-container">
            <table>
              <thead><tr>{data.compiled[0].map((h, ci) => <th key={ci} style={{ fontSize:11, padding:"6px 8px" }}>{h}</th>)}</tr></thead>
              <tbody>
                {data.compiled.slice(1).map((row, ri) => (
                  <tr key={ri}>{row.map((cell, ci) => (
                    <td key={ci} style={{ fontSize:11, padding:"4px 8px", verticalAlign:"top", fontWeight:ci===0?600:400 }}>
                      {cell === '' ? '\u2014' : cell}
                    </td>
                  ))}</tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      );
    }
    return <div className="empty-state"><div className="empty-title">{emptyMsg}</div></div>;
  }

  return (
    <div className="fade-in" style={{ display:"flex", flexDirection:"column", gap:16 }}>
      {Object.entries(data).map(([lotName, { compiled, supNames }]) => {
        if (!compiled?.length) return null;
        const keyColCount = compiled[0].length - (supNames?.length || 0);
        return (
          <div key={lotName} className="card">
            <div className="card-header">
              <span className="card-title">{lotName}</span>
              <span style={{ fontSize:11, color:"var(--text-muted)", marginLeft:8 }}>{supNames?.length || 0} fournisseur{(supNames?.length || 0) > 1 ? 's' : ''}</span>
            </div>
            <div className="card-body" style={{ padding:0 }}>
              <div className="table-container">
                <table>
                  <thead><tr>{compiled[0].map((h, ci) => (
                    <th key={ci} style={{ fontSize:11, padding:"6px 8px", textAlign:ci >= keyColCount ? "right" : "left" }}>{h}</th>
                  ))}</tr></thead>
                  <tbody>
                    {compiled.slice(1).map((row, ri) => (
                      <tr key={ri}>{row.map((cell, ci) => {
                        const isPrice = ci >= keyColCount;
                        return (
                          <td key={ci} style={{ fontSize:12, textAlign:isPrice?"right":"left", padding:"4px 8px" }}>
                            {cell === '' ? '\u2014' : cell}
                          </td>
                        );
                      })}</tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// PAGE

export default function AnalyseMarche() {
  const { id } = useParams();
  // Marchés de référence + marchés créés dans PRISM (nouveaux AO)
  const { newMarches = [] } = useNewMarches() || {};
  const marche = marches.find(m => m.id === id) || newMarches.find(m => m.id === id);
  const config = getAnalyseConfig(id);

  // ── Dossier state (restauré depuis le cache de session ou IndexedDB) ──
  const __s0 = getSession(id);
  const [dirHandle, setDirHandle] = useState(__s0.dirHandle || null);
  const [dirPath, setDirPath] = useState(__s0.dirPath || '');
  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState('');
  const [dirWarning, setDirWarning] = useState('');

  // Auto-charger le dossier lié depuis IndexedDB si pas de handle en session
  useEffect(() => {
    if (dirHandle) return;
    (async () => {
      try {
        const { getFolderHandle, verifyPermission } = await import('../../utils/folderStore.js');
        const handle = await getFolderHandle(id);
        if (handle) {
          const ok = await verifyPermission(handle);
          if (ok) {
            setDirHandle(handle);
            setDirPath(handle.name);
          }
        }
      } catch {}
    })();
  }, [id]);

  // ── Annuaire ──
  const { setMeta } = useMarcheMeta();
  const [annuaire, setAnnuaire] = useState(__s0.annuaire || []);
  const [dynDocLabels, setDynDocLabels] = useState(__s0.dynDocLabels || null);
  const [bundling, setBundling] = useState(false);
  const [bundleProgress, setBundleProgress] = useState('');
  const [edits, setEdits] = useState(__s0.edits || {});

  // ── Compilations ──
  const [qtData, setQtData] = useState(__s0.qtData || {});
  const [rseData, setRseData] = useState(__s0.rseData || {});
  const [bpuData, setBpuData] = useState(__s0.bpuData || {});
  const [chiffrageData, setChiffrageData] = useState(__s0.chiffrageData || {});

  // Persiste dans le cache session à chaque changement
  useEffect(() => {
    patchSession(id, { dirHandle, dirPath, annuaire, dynDocLabels, edits, qtData, rseData, bpuData, chiffrageData });
  }, [id, dirHandle, dirPath, annuaire, dynDocLabels, edits, qtData, rseData, bpuData, chiffrageData]);
  const [compilingQt, setCompilingQt] = useState(false);
  const [compilingRse, setCompilingRse] = useState(false);
  const [compilingBpu, setCompilingBpu] = useState(false);
  const [compilingChiffrage, setCompilingChiffrage] = useState(false);
  const [chiffrageMsg, setChiffrageMsg] = useState('');

  // ── Analyse xlsx (conservé pour compatibilité) ──
  const [analysisData, setAnalysisData] = useState(() => {
    try { return JSON.parse(localStorage.getItem("gm-analyse-" + id) || "null"); }
    catch { return null; }
  });
  const [localNotes, setLocalNotes] = useState({});

  const [activeTab, setActiveTab] = useState("__synthese__");

  // ── Lecture automatique des offres (prix, questionnaires) et notation ──
  const navigate = useNavigate();
  const { getSession: sessionNotation, setSession: poserSessionNotation } = useNotation();
  const [pipe, setPipe] = useState(() => { const r = lirePipeline(id); return r ? { etat: 'fini', message: '', res: r, version: 1 } : { etat: 'attente', message: '', res: null, version: 0 }; });
  const pipeEnCours = useRef(false);

  // Annulation : le suivi d'avancement lève une erreur dès que l'acheteur a cliqué sur « Annuler »
  const annulation = useRef(false);
  const suivre = poser => m => {
    if (annulation.current) { const e = new Error('Analyse annulée'); e.name = 'AbortError'; throw e; }
    poser(m);
  };
  function annulerAnalyse() { annulation.current = true; setScanProgress('Annulation…'); setPipe(p => (p.etat === 'encours' ? { ...p, message: { ...(typeof p.message === 'object' ? p.message : {}), detail: 'annulation…' } } : p)); }

  function notesDejaSaisies() {
    try {
      const sv = JSON.parse(localStorage.getItem('gm-notation-' + id) || 'null');
      return !!sv && Object.values(sv.notes || {}).some(n => n && Object.values(n).some(v => v != null && v !== ''));
    } catch { return false; }
  }
  function preparerNotation(res, force = false) {
    if (!res?.qt?.length) return false;
    if (!force && (sessionNotation(id) || notesDejaSaisies())) return false;
    const session = buildNotationSession(res.qt, 'QT');
    if (!session) return false;
    poserSessionNotation(id, session);
    try {
      const notes = {};
      session.questions.forEach(q => { notes[q.xlsxRowIdx] = q.notes; });
      localStorage.setItem('gm-notation-' + id, JSON.stringify({ fileName: session.fileName, notes, skipped: {} }));
    } catch (_) {}
    return true;
  }
  async function demarrerPipeline(handle) {
    if (!handle || pipeEnCours.current) return;
    pipeEnCours.current = true;
    setPipe(p => ({ ...p, etat: 'encours', message: { n: 1, total: 4, libelle: 'Prix', detail: 'recherche des fichiers…' } }));
    try {
      const res = await lancerPipelineOffres({ dirHandle: handle, marcheId: id, onEtape: suivre(m => setPipe(p => ({ ...p, message: m }))) });
      if (annulation.current) { annulation.current = false; pipeEnCours.current = false; setPipe(p => ({ ...p, etat: 'attente', message: '' })); return; }
      primeBpuCache(id, res.bpu, res.qt);
      primeQuestionnaireCache(id, 'QT', res.qt);
      primeQuestionnaireCache(id, 'RSE', res.rse);
      preparerNotation(res);
      // Chiffrage : annexes déjà standardisées si elles existent, sinon lecture directe du dossier brut
      try {
        let chif = {};
        try { chif = await compileChiffrage(handle, config); } catch { /* pas de dossier « Standardisés / Chiffrage » */ }
        if (!Object.keys(chif || {}).length) chif = comparatifDepuisPrix(res.chiffrage || []);
        setChiffrageData(chif);
        setChiffrageMsg(Object.keys(chif).length ? '' : "Ce dossier ne contient pas d'annexe de chiffrage : aucun classeur nommé « chiffrage », « simulation » ou « mission type ». Ce n'est pas une erreur : tous les marchés n'en demandent pas. Les prix unitaires sont dans l'onglet « Prix ».");
      } catch { /* le chiffrage est facultatif */ }
      setPipe(p => ({ etat: 'fini', message: '', res, version: p.version + 1 }));
    } catch (e) {
      setPipe(p => ({ ...p, etat: 'erreur', message: String(e?.message || e) }));
    }
    pipeEnCours.current = false;
  }
  // Page rouverte ou rechargée avec un dossier déjà analysé mais sans lecture des offres : on la relance
  const relanceFaite = useRef('');
  useEffect(() => {
    if (!dirHandle || !annuaire.length || scanning || pipe.etat !== 'attente' || pipeEnCours.current) return;
    if (relanceFaite.current === dirHandle.name) return;
    relanceFaite.current = dirHandle.name;
    demarrerPipeline(dirHandle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirHandle, annuaire.length, scanning, pipe.etat]);

  function commencerNotation() {
    const res = pipe.res;
    if (!res?.qt?.length) return;
    if (!sessionNotation(id)) {
      if (notesDejaSaisies() && !window.confirm('Des notes ont déjà été saisies pour ce marché. Recharger les questionnaires efface ces notes. Continuer ?')) return;
      if (!preparerNotation(res, true)) { window.alert('Aucune réponse exploitable dans les questionnaires techniques.'); return; }
    }
    navigate('/marche/' + id + '/notation');
  }

  // ── Handlers ──
  async function handleFolderAction(action) {
    let root = dirHandle;
    if (action === 'pick') {
      try {
        // Lecture seule : l'analyse ne fait que lire, et le dossier peut être sur le serveur des achats
        root = await window.showDirectoryPicker({ mode: 'read' });
        setDirHandle(root);
        setDirPath(root.name);
        setAnnuaire([]); setEdits({}); setDirWarning('');
        // Persister le handle dans IndexedDB pour le retrouver dans la page Documents
        import('../../utils/folderStore.js').then(({ saveFolderHandle }) => saveFolderHandle(id, root)).catch(() => {});
      } catch (e) { if (e.name !== 'AbortError') console.error(e); return; }
    }
    if (!root) return;
    annulation.current = false;
    setScanning(true); setAnnuaire([]); setEdits({}); setScanProgress('Ouverture du dossier…');
    try {
      const { rows, warning, docLabels } = await scanAnnuaire(root, config, suivre(setScanProgress));
      setAnnuaire(rows);
      // Persiste pour la page Contacts (annuaire fournisseurs aggregé)
      try {
        const fournisseurs = rows.map(r => ({
          nom: r['Nom fournisseur'],
          contacts: (r._contacts && r._contacts.length)
            ? r._contacts
            : ((r.PRENOM || r.NOM || r.TEL || r.MAIL)
              ? [{ prenom: r.PRENOM, nom: r.NOM, fonction: r.FONCTION, tel: r.TEL, mail: r.MAIL }]
              : []),
        }));
        setMeta(id, { fournisseurs, fournisseursScanDate: new Date().toISOString() });
      } catch (e) { console.warn('persist fournisseurs failed', e); }
      if (docLabels) setDynDocLabels(docLabels);
      if (warning) setDirWarning(warning);
      else if (!rows.length) setDirWarning('Aucun fournisseur détecté — le dossier doit contenir un sous-dossier par fournisseur avec ses fichiers de réponse (QT, BPU, RSE…).');
      else setDirWarning('');
    } catch (e) {
      if (e?.name === 'AbortError' || annulation.current) { setAnnuaire([]); setDirWarning('Analyse annulée. Cliquez sur « Analyser » pour la relancer.'); }
      else { console.error(e); setDirWarning('Échec de l\'analyse : ' + (e?.message || e) + '. Resélectionnez le dossier puis relancez.'); }
    }
    setScanning(false); setScanProgress('');
    // Prix et questionnaires sont lus dans la foulée, sans clic (sauf si l'analyse vient d'être annulée)
    if (annulation.current) { annulation.current = false; return; }
    demarrerPipeline(root);
  }

  async function handleBundle() {
    if (!dirHandle) return;
    setBundling(true); setBundleProgress('');
    try {
      const blob = await bundleResponsesByDocType(dirHandle, setBundleProgress);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${dirPath || 'reponses'}_par_type.zip`;
      document.body.appendChild(a); a.click(); a.remove();
      URL.revokeObjectURL(url);
    } catch (e) { setDirWarning(e.message || String(e)); }
    setBundling(false); setBundleProgress('');
  }

  async function handleDropFolder(handle) {
    setDirHandle(handle);
    setDirPath(handle.name);
    setAnnuaire([]); setEdits({}); setDirWarning('');
    // Run scan immediately with the handle (state won't be updated yet)
    annulation.current = false;
    setScanning(true); setScanProgress('Ouverture du dossier…');
    try {
      const { rows, warning, docLabels } = await scanAnnuaire(handle, config, suivre(setScanProgress));
      setAnnuaire(rows);
      try {
        const fournisseurs = rows.map(r => ({
          nom: r['Nom fournisseur'],
          contacts: (r._contacts && r._contacts.length)
            ? r._contacts
            : ((r.PRENOM || r.NOM || r.TEL || r.MAIL)
              ? [{ prenom: r.PRENOM, nom: r.NOM, fonction: r.FONCTION, tel: r.TEL, mail: r.MAIL }]
              : []),
        }));
        setMeta(id, { fournisseurs, fournisseursScanDate: new Date().toISOString() });
      } catch (e) { console.warn('persist fournisseurs failed', e); }
      if (docLabels) setDynDocLabels(docLabels);
      if (warning) setDirWarning(warning);
      else if (!rows.length) setDirWarning('Aucun fournisseur détecté — le dossier doit contenir un sous-dossier par fournisseur avec ses fichiers de réponse (QT, BPU, RSE…).');
      else setDirWarning('');
    } catch (e) {
      if (e?.name === 'AbortError' || annulation.current) { setAnnuaire([]); setDirWarning('Analyse annulée. Cliquez sur « Analyser » pour la relancer.'); }
      else { console.error(e); setDirWarning('Échec de l\'analyse : ' + (e?.message || e) + '. Resélectionnez le dossier puis relancez.'); }
    }
    setScanning(false); setScanProgress('');
    // Prix et questionnaires sont lus dans la foulée, sans clic (sauf si l'analyse vient d'être annulée)
    if (annulation.current) { annulation.current = false; return; }
    demarrerPipeline(handle);
  }

  async function handleCompileQT(selectedLots) {
    if (!dirHandle) return;
    setCompilingQt(true);
    try { setQtData(await compileQT(dirHandle, config, selectedLots)); }
    catch (e) { console.error(e); setDirWarning(e.message); }
    setCompilingQt(false);
  }

  async function handleCompileRSE() {
    if (!dirHandle) return;
    setCompilingRse(true);
    try { setRseData(await compileRSE(dirHandle)); }
    catch (e) { console.error(e); setDirWarning(e.message); }
    setCompilingRse(false);
  }

  async function handleCompileBPU() {
    if (!dirHandle) return;
    setCompilingBpu(true);
    try { setBpuData(await compileBPU(dirHandle, config)); }
    catch (e) { console.error(e); setDirWarning(e.message); }
    setCompilingBpu(false);
  }

  async function handleCompileChiffrage() {
    if (!dirHandle) return;
    setCompilingChiffrage(true);
    setChiffrageMsg('');
    try {
      const data = await compileChiffrage(dirHandle, config);
      setChiffrageData(data);
      if (!Object.keys(data || {}).length) setChiffrageMsg("Aucune annexe de chiffrage exploitable n'a été trouvée dans ce dossier.");
    } catch (e) {
      console.error(e);
      setChiffrageMsg(/introuvable/i.test(e.message)
        ? "Cette compilation attend les annexes de chiffrage déjà standardisées, dans un sous-dossier « Standardisés / Chiffrage » (format Profil / Niveau / Durée des marchés de prestations). Ce dossier n'en contient pas : le chiffrage ne peut pas être compilé ici."
        : 'Compilation impossible : ' + e.message);
    }
    setCompilingChiffrage(false);
  }

  const setCell = (ri, col, value) => setEdits(e => ({ ...e, [ri]: { ...(e[ri] || {}), [col]: value } }));

  const setNote = useCallback((qKey, equipement, value) => {
    setLocalNotes(prev => ({ ...prev, [qKey]: { ...(prev[qKey] || {}), [equipement]: value } }));
  }, []);

  const mergedData = useMemo(() => {
    if (!analysisData) return null;
    const hasOverrides = Object.keys(localNotes).length > 0;
    if (!hasOverrides) return analysisData;
    return {
      ...analysisData,
      criteres: analysisData.criteres.map(c => {
        const overrides = localNotes[c.qKey];
        if (!overrides) return c;
        const merged = { ...c.notes };
        for (const [eq, val] of Object.entries(overrides)) {
          if (val === "skip" || (val != null && val !== undefined)) merged[eq] = val;
          else delete merged[eq];
        }
        return { ...c, notes: merged };
      }),
    };
  }, [analysisData, localNotes]);

  const layoutTitle = marche ? marche.reference + " \u2014 " + marche.nom : "Analyse des offres";

  // ── Navigation : trois étapes, avec des sous-vues pour la comparaison ──
  const ETAPES = [
    { id: 'pieces',   n: 1, label: 'Pièces reçues',        desc: 'Qui a fourni quoi, pièces manquantes, relances', defaut: '__synthese__' },
    { id: 'comparer', n: 2, label: 'Prix et questionnaires', desc: 'Les prix et les réponses de tous les candidats, lus automatiquement et exportables', defaut: '__bpu_std__' },
    { id: 'diffuser', n: 3, label: 'Publier aux centres',  desc: 'Après attribution : copier les pièces du marché dans le SharePoint de chaque centre', defaut: '__classement__' },
  ];
  const COMPARAISONS = [
    { id: '__bpu_std__',   label: 'Prix',                    desc: 'Bordereaux de prix unitaires (BPU) : les prix de tous les candidats, article par article, dans un même tableau.' },
    { id: '__qt_std__',    label: 'Questionnaire technique', desc: 'Questionnaire technique (QT, annexe au CCTP) : les réponses des candidats, question par question.' },
    { id: '__rse_std__',   label: 'Questionnaire RSE',       desc: 'Questionnaire de responsabilité sociale et environnementale : les réponses des candidats côte à côte.' },
    { id: '__chiffrage__', label: 'Chiffrage',               desc: 'Annexe de chiffrage (simulation ou mission type chiffrée par les candidats) : les montants côte à côte.' },
  ];
  // Onglets issus d'une grille d'analyse Excel importée
  if (analysisData) {
    COMPARAISONS.push({ id: '__overview__', label: "Notation — vue d'ensemble", desc: "Classement et scores issus de la grille d'analyse importée." });
    analysisData.sections.forEach(sec => COMPARAISONS.push({ id: sec.name, label: sec.name, desc: "Notation de la section « " + sec.name + " » de la grille d'analyse." }));
    COMPARAISONS.push({ id: '__tco__', label: 'Finances', desc: "Synthèse financière de la grille d'analyse." });
  }
  const etapeActive = activeTab === '__qc__' ? 'outils'
    : activeTab === '__classement__' ? 'diffuser'
    : COMPARAISONS.some(c => c.id === activeTab) ? 'comparer' : 'pieces';
  const comparaison = COMPARAISONS.find(c => c.id === activeTab);

  return (
    <Layout title={layoutTitle} sub={"\u2014 Analyse des offres"}>
      <MarcheNavTabs />

      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
        <WorkflowStepToggle marcheId={id} stepKey="analyse" />
      </div>

      <FolderPickerZone
        onScan={handleFolderAction}
        scanning={scanning}
        scanProgress={scanProgress}
        dirPath={dirPath}
        warning={dirWarning}
        nbFournisseurs={annuaire.length}
        onBundle={handleBundle}
        bundling={bundling}
        bundleProgress={bundleProgress}
        onDropFolder={handleDropFolder}
        onCancel={annulerAnalyse}
      />

      {/* Étapes du module */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10, marginBottom: 8 }}>
        {ETAPES.map(e => {
          const on = etapeActive === e.id;
          return (
            <button key={e.id} onClick={() => setActiveTab(e.defaut)} style={{
              textAlign: 'left', fontFamily: 'inherit', cursor: 'pointer', padding: '12px 14px', borderRadius: 12, minWidth: 0,
              border: on ? '2px solid var(--orange)' : '1px solid var(--border-strong)', background: on ? 'var(--orange-soft)' : 'var(--surface)',
              display: 'flex', gap: 12, alignItems: 'center',
            }}>
              <span style={{ width: 28, height: 28, borderRadius: 14, flexShrink: 0, background: on ? 'var(--orange)' : '#e5e7eb', color: on ? '#fff' : '#4b5563', fontWeight: 700, fontSize: 14, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>{e.n}</span>
              <span style={{ minWidth: 0 }}>
                <span style={{ display: 'block', fontSize: 14.5, fontWeight: 700, color: 'var(--text)' }}>{e.label}</span>
                <span style={{ display: 'block', fontSize: 12, color: 'var(--text-3)' }}>{e.desc}</span>
              </span>
            </button>
          );
        })}
      </div>
      {pipe.etat === 'encours' && (() => {
        const m = typeof pipe.message === 'object' && pipe.message ? pipe.message : { n: 1, total: 4, libelle: '', detail: String(pipe.message || '') };
        const f = (m.detail.match(/(\d+)\s*\/\s*(\d+)/) || []).slice(1).map(Number);
        const part = f.length === 2 && f[1] > 0 ? Math.min(f[0] / f[1], 1) : 0;
        const global = Math.round(((m.n - 1) + part) / m.total * 100);
        return (
          <div role="status" style={{ background: '#fff7ed', border: '2px solid var(--orange)', borderRadius: 12, padding: '12px 16px', marginBottom: 12 }}>
            <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ width: 18, height: 18, borderRadius: 9, border: '3px solid #fdba74', borderTopColor: 'var(--orange)', animation: 'spin 0.9s linear infinite', flexShrink: 0 }} />
              <span style={{ fontSize: 15, fontWeight: 700, color: '#7c2d12' }}>Lecture des prix et des questionnaires — étape {m.n} sur {m.total} : {m.libelle}</span>
              <span style={{ fontSize: 15, fontWeight: 700, color: '#7c2d12', marginLeft: 'auto' }}>{global} %</span>
              <button className="btn btn-sm" onClick={annulerAnalyse}>Annuler</button>
            </div>
            <div style={{ height: 8, borderRadius: 4, background: '#fed7aa', overflow: 'hidden', margin: '10px 0 6px' }}>
              <div style={{ width: global + '%', height: '100%', background: 'var(--orange)', transition: 'width .3s' }} />
            </div>
            <div style={{ fontSize: 13, color: '#7c2d12', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.detail}</div>
            <div style={{ fontSize: 12.5, color: '#9a3412', marginTop: 2 }}>Vous pouvez consulter « Pièces reçues » pendant ce temps. Les onglets Prix et Questionnaires se rempliront à la fin, la notation aussi.</div>
            <style>{'@keyframes spin { to { transform: rotate(360deg); } }'}</style>
          </div>
        );
      })()}
      <div style={{ textAlign: 'right', marginBottom: 12 }}>
        <button onClick={() => setActiveTab('__qc__')} style={{ background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12, color: etapeActive === 'outils' ? 'var(--orange-h)' : 'var(--text-3)', textDecoration: 'underline' }}>
          Outil : mesurer la fiabilité de la détection (contrôle qualité)
        </button>
      </div>

      {etapeActive === 'comparer' && (() => {
        const r = resumePipeline(pipe.res);
        const nomMarche = marche?.reference || marche?.nom || dirPath || 'marche';
        const pastille = (ok, texte) => (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderRadius: 999, fontSize: 12.5, fontWeight: 600,
            background: ok ? '#dcfce7' : '#f3f4f6', color: ok ? '#166534' : '#6b7280' }}>{ok ? '✓' : '—'} {texte}</span>
        );
        return (
          <div className="card" style={{ marginBottom: 14 }}>
            <div className="card-body" style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              {pipe.etat === 'encours' && <span style={{ fontSize: 13.5, color: 'var(--text)', fontWeight: 600 }}>Lecture automatique en cours : l'avancement est affiché dans le bandeau orange ci-dessus. Les résultats apparaîtront ici.</span>}
              {pipe.etat === 'erreur' && <span style={{ fontSize: 13, color: '#b91c1c' }}>Lecture des offres impossible : {String(pipe.message)}</span>}
              {pipe.etat === 'attente' && <span style={{ fontSize: 13, color: 'var(--text-3)' }}>{dirHandle ? 'Les prix et questionnaires seront lus dès que le dossier aura été analysé.' : 'Sélectionnez le dossier des offres : prix et questionnaires sont lus automatiquement.'}</span>}
              {pipe.etat === 'fini' && r && (<>
                <span style={{ fontSize: 13, color: 'var(--text-2)', fontWeight: 600 }}>Lu automatiquement :</span>
                {pastille(r.prix > 0, `Prix — ${r.prix} fournisseur(s)${r.variantesPrix ? ' + ' + r.variantesPrix + ' variante(s)' : ''}`)}
                {pastille(r.qt > 0, `Questionnaire technique — ${r.qt}${r.variantesQt ? ' + ' + r.variantesQt + ' variante(s)' : ''}`)}
                {pastille(r.rse > 0, `Questionnaire RSE — ${r.rse}`)}
              </>)}
              <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 8, flexWrap: 'wrap' }}>
                {dirHandle && pipe.etat !== 'encours' && (
                  <button className="btn btn-sm" onClick={() => demarrerPipeline(dirHandle)}>{pipe.etat === 'fini' ? 'Relire' : 'Lire les offres'}</button>
                )}
                <button className="btn btn-primary" disabled={!(r && r.qt > 0)} onClick={commencerNotation}
                  title="Ouvre l'étape « Notation » de la frise, déjà alimentée par les réponses de tous les questionnaires techniques">Passer à la notation →</button>
              </span>
            </div>
            <div className="card-body" style={{ borderTop: '1px solid var(--border)', fontSize: 12.5, color: 'var(--text-3)' }}>
              Cette étape sert à <strong>consulter et exporter</strong> ce que les candidats ont remis : leurs prix et leurs réponses aux questionnaires, mis côte à côte.
              On n'y note rien. La <strong>notation</strong> se fait à l'étape « Notation » de la frise en haut de page, qui reprend automatiquement ces mêmes réponses.
            </div>
          </div>
        );
      })()}

      {etapeActive === 'comparer' && (
        <div style={{ marginBottom: 16 }}>
          <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
            <div className="tabs" style={{ marginBottom: 0, flexWrap: 'wrap' }}>
              {COMPARAISONS.map(c => (
                <div key={c.id} className={'tab' + (activeTab === c.id ? ' active' : '')} onClick={() => setActiveTab(c.id)}>{c.label}</div>
              ))}
            </div>
            {(() => {
              const r = resumePipeline(pipe.res);
              const nomMarche = marche?.reference || marche?.nom || dirPath || 'marche';
              const bouton = (libelle, actif, action) => (
                <button onClick={action} disabled={!actif} title={actif ? `Télécharger « ${libelle} » au format Excel` : 'Rien à exporter pour l\'instant'}
                  style={{ display: 'inline-flex', gap: 6, alignItems: 'center', padding: '7px 12px', borderRadius: 8, fontFamily: 'inherit', fontSize: 13, fontWeight: 600, cursor: actif ? 'pointer' : 'not-allowed',
                    border: '1px solid ' + (actif ? '#15803d' : '#d1d5db'), background: actif ? '#16a34a' : '#f3f4f6', color: actif ? '#fff' : '#9ca3af' }}>
                  <span aria-hidden>⬇</span>{libelle}
                </button>
              );
              return (
                <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--text-2)' }}>Export Excel :</span>
                  {bouton('Prix', !!r?.prix, () => exporterPrix(pipe.res.bpu, nomMarche))}
                  {bouton('Questionnaire technique', !!r?.qt, () => exporterQuestionnaire(pipe.res.qt, 'QT', nomMarche))}
                  {bouton('Questionnaire RSE', !!r?.rse, () => exporterQuestionnaire(pipe.res.rse, 'RSE', nomMarche))}
                  {bouton('Pièces et contacts', annuaire.length > 0, () => exporterPieces(annuaire, (dynDocLabels || config.docLabels) || [], nomMarche))}
                </div>
              );
            })()}
          </div>
          {comparaison && <div style={{ fontSize: 13, color: 'var(--text-2)' }}>{comparaison.desc}</div>}
        </div>
      )}

      {activeTab === "__synthese__" && (
        <SyntheseOffresTab annuaire={annuaire} edits={edits} marche={marche || { id }} dirHandle={dirHandle} setCell={setCell} lecture={pipe.res}
          docLabels={(dynDocLabels || config.docLabels) || []}
          renderTableau={() => (
            <AnnuaireTab annuaire={annuaire} edits={edits} setCell={setCell}
              config={dynDocLabels ? { ...config, docLabels: dynDocLabels } : config} />
          )} />
      )}

      {activeTab === "__bpu_std__" && (
        <StandardisationBpuTab key={'bpu' + pipe.version} dirHandle={dirHandle} marcheId={id} lectureEnCours={pipe.etat === 'encours'} />
      )}

      {activeTab === "__qt_std__" && (
        <StandardisationQuestionnaireTab key={'qt' + pipe.version} dirHandle={dirHandle} marcheId={id} subdir="QT" docType="QT" label="QT" lectureEnCours={pipe.etat === 'encours'} />
      )}

      {activeTab === "__rse_std__" && (
        <StandardisationQuestionnaireTab key={'rse' + pipe.version} dirHandle={dirHandle} marcheId={id} subdir="RSE" docType="RSE" label="RSE" lectureEnCours={pipe.etat === 'encours'} />
      )}

      {activeTab === "__qc__" && (
        <QualityControlTab annuaire={annuaire} marcheNom={marche?.nom || marche?.reference} />
      )}

      {activeTab === "__classement__" && (
        <ClassementClccTab dirHandle={dirHandle} marche={marche || { id }} />
      )}

      {activeTab === "__chiffrage__" && (
        <div className="fade-in">
          <div className="card" style={{ marginBottom:16 }}>
            <div className="card-body" style={{ display:"flex", gap:12, alignItems:"center" }}>
<span style={{ fontSize: 13, color: 'var(--text-3)' }}>{pipe.etat === 'encours' ? 'Lecture des annexes de chiffrage…' : Object.keys(chiffrageData || {}).length ? 'Annexes de chiffrage lues automatiquement, une colonne par candidat.' : (dirHandle ? '' : 'Sélectionnez le dossier des offres : le chiffrage est lu automatiquement.')}</span>
              {chiffrageMsg && <span style={{ fontSize: 13, color: 'var(--amber-text)' }}>{chiffrageMsg}</span>}
            </div>
          </div>
          <ComparatifTab data={chiffrageData} title="Chiffrage" emptyMsg="Aucune donn\u00e9e Chiffrage" />
        </div>
      )}

      {activeTab === "__overview__" && mergedData && <OverviewTab data={mergedData} />}
      {activeTab === "__tco__" && mergedData && <TCOTab data={mergedData} />}
      {analysisData && analysisData.sections.map(s =>
        activeTab === s.name
          ? <SectionTab key={s.name} section={s} data={mergedData} onSetNote={setNote} />
          : null
      )}
    </Layout>
  );
}
