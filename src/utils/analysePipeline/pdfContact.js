/**
 * pdfContact.js
 * Extraction PRENOM/NOM/TEL/MAIL depuis un PDF "Fiche Contacts".
 * Supporte plusieurs contacts par fiche (sections "Interlocuteur ...").
 */
import * as pdfjsLib from 'pdfjs-dist/build/pdf.mjs';
import pdfWorker from 'pdfjs-dist/build/pdf.worker.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorker;

const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
// Téléphones FR : accepte "+33 (0) 6 25 87 50 73", "06.25.87.50.73", etc.
const PHONE_RE = /(?:\+33|0033|0)\s*(?:\(0\)\s*)?[1-9](?:[\s.\-]*\d){8}/g;

function norm(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

async function pdfExtract(arrayBuffer) {
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const lines = [];
  const formValues = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    const items = content.items
      .filter(it => it.str && it.str.trim())
      .map(it => ({ str: it.str, x: it.transform[4], y: Math.round(it.transform[5]) }));
    const byY = {};
    for (const it of items) {
      const k = it.y;
      (byY[k] ||= []).push(it);
    }
    for (const y of Object.keys(byY).sort((a, b) => b - a)) {
      const line = byY[y].sort((a, b) => a.x - b.x).map(it => it.str).join(' ').replace(/\s+/g, ' ').trim();
      if (line) lines.push(line);
    }
    try {
      const annots = await page.getAnnotations();
      for (const a of annots) {
        if (a.fieldName && a.fieldValue) {
          formValues.push({ name: String(a.fieldName), value: String(a.fieldValue) });
        }
      }
    } catch {}
  }
  return { text: lines.join('\n'), lines, formValues };
}

const compactPunct = (s) => s
  .replace(/\s*@\s*/g, '@')
  .replace(/\s*\.\s*/g, '.')
  .replace(/\s*-\s*/g, '-');

function cleanPhone(s) {
  return String(s).replace(/\s+/g, ' ').replace(/\s*\(0\)\s*/, '').trim();
}

function splitNameValue(v) {
  let s = String(v || '').trim();
  if (!s) return null;
  s = s.replace(/\s*\([^)]*\)\s*/g, ' ');
  s = s.replace(/^(M\.|Mr\.?|Mme\.?|Mlle\.?|Monsieur|Madame|Dr\.?)\s+/i, '');
  s = s.replace(/\.{3,}/g, ' ');
  s = s.replace(/[\s.]+$/g, '').replace(/^[\s.]+/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return null;
  const tokens = s.split(/\s+/);
  if (tokens.length < 2) return { prenom: '', nom: tokens[0] || '' };
  const isUpper = (t) => t.length >= 2 && t === t.toUpperCase() && /[A-ZÀ-Ý]/.test(t);
  const upperTokens = tokens.filter(isUpper);
  if (upperTokens.length) {
    const nom = tokens.filter(isUpper).join(' ');
    const prenom = tokens.filter(t => !isUpper(t)).join(' ');
    return { nom, prenom };
  }
  if (/^[A-ZÀ-Ý]/.test(tokens[0]) && /^[A-ZÀ-Ý]/.test(tokens[1])) {
    return { prenom: tokens[0], nom: tokens.slice(1).join(' ') };
  }
  return null;
}

// Détecte un label connu en début de ligne, avec ou sans ":"
const LABEL_RE = /^\s*(nom\s*&?\s*pr[eé]nom|nom et pr[eé]nom|pr[eé]nom et nom|pr[eé]nom|nom|t[eé]l[eé]phone|tel|telephone|portable|mobile|fax|fonction|e[\s-]?mail|mail|courriel|adresse)\s*[:\-]?\s*(.*)$/i;

function classifyLabel(rawLabel) {
  const l = norm(rawLabel).replace(/\s+/g, ' ');
  if (/^(nom\s*&?\s*prenom|nom et prenom|prenom et nom)$/.test(l)) return 'fullname';
  if (/^prenom$/.test(l)) return 'prenom';
  if (/^nom$/.test(l)) return 'nom';
  if (/^(tel|telephone|portable|mobile)$/.test(l)) return 'tel';
  if (/^(e-?mail|mail|courriel)$/.test(l)) return 'mail';
  if (/^fonction$/.test(l)) return 'fonction';
  if (/^fax$/.test(l)) return 'skip';
  if (/^adresse$/.test(l)) return 'skip';
  return null;
}

function isPlaceholder(v) {
  if (!v) return true;
  const t = v.replace(/[\s.\-_]/g, '');
  return t.length === 0;
}

function extractContactFromBlock(blockLines) {
  const c = { prenom: '', nom: '', tel: '', mail: '', fonction: '' };
  const blockText = blockLines.join('\n');
  const blockTextCompact = compactPunct(blockText);

  // Email
  const mails = (blockText.match(EMAIL_RE) || []).concat(blockTextCompact.match(EMAIL_RE) || []);
  if (mails.length) c.mail = mails[0];

  // Téléphone
  const tels = (blockText.match(PHONE_RE) || []).concat(blockTextCompact.match(PHONE_RE) || []);
  if (tels.length) c.tel = cleanPhone(tels[0]);

  // Labels
  for (let i = 0; i < blockLines.length; i++) {
    const line = blockLines[i];
    const m = line.match(LABEL_RE);
    if (!m) continue;
    const kind = classifyLabel(m[1]);
    if (!kind || kind === 'skip') continue;
    let value = (m[2] || '').trim();
    if (isPlaceholder(value) && i + 1 < blockLines.length) {
      const next = blockLines[i + 1];
      if (!LABEL_RE.test(next)) value = next.trim();
    }
    value = value.replace(/\.{3,}/g, ' ').replace(/\s+/g, ' ').trim();
    if (isPlaceholder(value)) continue;
    if (kind === 'fullname') {
      const sp = splitNameValue(value);
      if (sp) { if (!c.prenom) c.prenom = sp.prenom; if (!c.nom) c.nom = sp.nom; }
    } else if (kind === 'prenom' && !c.prenom) {
      c.prenom = value;
    } else if (kind === 'nom' && !c.nom) {
      c.nom = value;
    } else if (kind === 'tel' && !c.tel) {
      c.tel = cleanPhone(value);
    } else if (kind === 'fonction' && !c.fonction) {
      c.fonction = value;
    } else if (kind === 'mail' && !c.mail) {
      const mm = value.match(EMAIL_RE) || compactPunct(value).match(EMAIL_RE);
      if (mm) c.mail = mm[0];
    }
  }

  // Si nom contient prenom + NOM collés
  if (c.nom && !c.prenom) {
    const sp = splitNameValue(c.nom);
    if (sp) { c.prenom = sp.prenom; c.nom = sp.nom; }
  }
  if (c.prenom && !c.nom) {
    const sp = splitNameValue(c.prenom);
    if (sp) { c.prenom = sp.prenom; c.nom = sp.nom; }
  }

  // Fallback prenom.nom@
  if (!c.prenom && !c.nom && c.mail) {
    const local = c.mail.split('@')[0];
    const parts = local.split(/[._-]/).filter(Boolean);
    if (parts.length >= 2 && !/^(contact|info|admin|commercial|facturation|comptab)/i.test(parts[0])) {
      c.prenom = parts[0].charAt(0).toUpperCase() + parts[0].slice(1);
      c.nom = parts.slice(1).join(' ').toUpperCase();
    }
  }

  return c;
}

const SECTION_RE = /^(interlocuteur|contact\s+commercial|contact\s+technique|r[eé]f[eé]rent|responsable)/i;

export function extractAllContactsFromText(text, lines = null) {
  const ls = lines || text.split(/[\n\r]+/).map(l => l.trim()).filter(Boolean);
  // Découpe en blocs sur les en-têtes "Interlocuteur ..." / "Contact Commercial ..."
  const blocks = [];
  let current = [];
  for (const line of ls) {
    if (SECTION_RE.test(line)) {
      if (current.length) blocks.push(current);
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length) blocks.push(current);

  const contacts = [];
  const seen = new Set();
  for (const blk of blocks) {
    const c = extractContactFromBlock(blk);
    if (!c.mail && !c.tel && !c.nom && !c.prenom) continue;
    const key = (c.mail || '') + '|' + (c.nom || '') + '|' + (c.prenom || '');
    if (seen.has(key)) continue;
    seen.add(key);
    contacts.push(c);
  }
  return affinerContacts(contacts, text);
}

const TLD_CONNUS = new Set(['com', 'fr', 'net', 'org', 'eu', 'de', 'io', 'ai', 'co', 'uk', 'ch', 'be', 'it', 'es', 'nl', 'se', 'fi', 'dk', 'no', 'at', 'pt', 'ie',
  'us', 'ca', 'jp', 'cn', 'kr', 'in', 'lu', 'pl', 'cz', 'health', 'bio', 'tech', 'group', 'med', 'care', 'pro', 'info', 'biz', 'gouv', 'asso', 'paris']);
const PAS_UN_PRENOM = /^(nom|prenom|prénom|fonction|referent|référent|ao|produit|contact|interlocuteur|telephone|téléphone|mail|email|madame|monsieur|mme|mr|m|societe|société|identite|identité|signataire|commercial|technique|directeur|directrice|responsable|ingenieur|ingénieur|chef|manager|president|président|pdg|ceo|et|de|du|la|le)$/i;

/**
 * Corrige deux défauts de lecture des fiches contacts :
 *  - adresse coupée par un retour à la ligne dans une cellule (« a.b@societe.Development », « a.b@societe.c ») :
 *    le domaine est repris d'une autre adresse complète de la même fiche ;
 *  - prénom réduit à l'initiale tirée de l'adresse (« J MARTIN ») : le prénom entier est repris
 *    du texte de la fiche quand il y figure à côté du nom.
 */
export function affinerContacts(contacts, text) {
  const txt = String(text || '');
  const domaines = new Map(); // « societe » → « societe.com »
  for (const m of txt.matchAll(/@([A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)*)\.([a-z]{2,})(?![A-Za-z])/g)) {
    if (TLD_CONNUS.has(m[2])) domaines.set(m[1].toLowerCase(), m[1].toLowerCase() + '.' + m[2]);
  }
  const esc = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const estNom = v => /[A-Za-zÀ-ÿ]{2}/.test(String(v || ''));
  const cap = v => v ? v[0].toUpperCase() + v.slice(1).toLowerCase() : '';
  // Fiche contact Unicancer : « Nom & Prénom <deux mots> » désigne le signataire (premier contact de la fiche)
  const sig = txt.match(/Nom\s*(?:&|et)\s*Pr[ée]nom\s*:?\s+([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'\-]+)\s+([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'\-]+)/);
  return contacts.map((c0, rang) => {
    const c = { ...c0 };
    // Un « nom » d'un seul caractère (« & », une initiale) est un reste de l'en-tête du formulaire
    if (!estNom(c.nom)) c.nom = '';
    if (c.prenom && !/[A-Za-zÀ-ÿ]/.test(c.prenom)) c.prenom = '';
    const local = String(c.mail || '').split('@')[0].toLowerCase();
    const parts = local.split(/[._]/).filter(x => /^[a-zà-ÿ\-]+$/.test(x));
    if (rang === 0 && sig && !c.nom) {
      const [a, b] = [sig[1], sig[2]];
      if (!PAS_UN_PRENOM.test(a) && !PAS_UN_PRENOM.test(b)) {
        // Le nom est le mot en capitales, sinon celui que l'adresse place en second (prenom.nom@), sinon le premier
        const aEstNom = a === a.toUpperCase() && b !== b.toUpperCase() ? true
          : b === b.toUpperCase() && a !== a.toUpperCase() ? false
          : parts.length === 2 ? parts[1].startsWith(a.toLowerCase().slice(0, 4)) : true;
        c.nom = (aEstNom ? a : b).toUpperCase(); c.prenom = cap(aEstNom ? b : a);
      }
    }
    // Adresse « prenom.nom@ » ou « p.nom@ » : de quoi compléter un nom ou un prénom manquant
    if (parts.length === 2 && parts[1].length >= 2) {
      if (!c.nom) c.nom = parts[1].toUpperCase();
      if (!String(c.prenom || '').trim() && parts[0].length >= 2 && c.nom.toLowerCase() === parts[1]) c.prenom = cap(parts[0]);
      else if (!String(c.prenom || '').trim() && parts[0].length === 1 && c.nom.toLowerCase() === parts[1]) c.prenom = parts[0].toUpperCase();
    }
    if (c.mail && c.mail.includes('@')) {
      const [local, dom] = c.mail.split('@');
      const parts = dom.split('.'); const tld = parts.pop() || '';
      if (!TLD_CONNUS.has(tld)) {
        const hote = (parts.length ? parts.join('.') : tld).toLowerCase();
        if (domaines.has(hote)) c.mail = local + '@' + domaines.get(hote);
      }
    }
    const nom = String(c.nom || '').trim();
    if (nom.length >= 3 && String(c.prenom || '').trim().length <= 1) {
      const initiale = String(c.prenom || '').trim().toLowerCase();
      const mot = "([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'\\-]{2,})";
      const rx = new RegExp(`(?:^|[^A-Za-zÀ-ÿ])${mot}\\s+${esc(nom)}(?![A-Za-zÀ-ÿ])|(?:^|[^A-Za-zÀ-ÿ])${esc(nom)}\\s+${mot}(?![A-Za-zÀ-ÿ])`, 'gi');
      for (const m of txt.matchAll(rx)) {
        const cand = m[1] || m[2];
        if (!cand || PAS_UN_PRENOM.test(cand) || cand.toLowerCase() === nom.toLowerCase()) continue;
        if (initiale && cand[0].toLowerCase() !== initiale) continue;
        c.prenom = cand[0].toUpperCase() + cand.slice(1).toLowerCase();
        break;
      }
    }
    return c;
  });
}

// Compat : renvoie le premier contact trouvé
export function extractContactFromText(text, lines = null, formValues = []) {
  // Form fields prioritaires
  const fromForm = { prenom: '', nom: '', tel: '', mail: '' };
  for (const { name, value } of formValues || []) {
    const ln = norm(name);
    const v = String(value).trim();
    if (!v) continue;
    if (!fromForm.prenom && /prenom|first.?name/.test(ln)) fromForm.prenom = v;
    else if (!fromForm.nom && /(^|[^a-z])nom([^a-z]|$)|last.?name/.test(ln)) fromForm.nom = v;
    else if (!fromForm.tel && /tel|phone|mobile|portable/.test(ln)) fromForm.tel = v;
    else if (!fromForm.mail && /mail|courriel/.test(ln)) fromForm.mail = v;
  }
  const all = extractAllContactsFromText(text, lines);
  if (all.length) {
    const first = all[0];
    return {
      prenom: first.prenom || fromForm.prenom,
      nom: first.nom || fromForm.nom,
      tel: first.tel || fromForm.tel,
      mail: first.mail || fromForm.mail,
    };
  }
  return fromForm;
}

/** Texte brut d'un fichier PDF ou Word (objet File). */
export async function extractTextFromFile(file) {
  const buf = await file.arrayBuffer();
  if (/\.pdf$/i.test(file.name)) return (await pdfExtract(buf)).text || '';
  if (/\.docx$/i.test(file.name)) {
    const mammoth = (await import('mammoth/mammoth.browser')).default;
    return (await mammoth.extractRawText({ arrayBuffer: buf })).value || '';
  }
  throw new Error('Format non pris en charge : choisissez un fichier PDF ou Word (.docx).');
}

export async function extractAllContactsFromPdfFile(fileHandle) {
  const file = await fileHandle.getFile();
  const buf = await file.arrayBuffer();
  const { text, lines, formValues } = await pdfExtract(buf);
  const contacts = extractAllContactsFromText(text, lines);
  if (typeof window !== 'undefined') {
    window.__pdfContactDebug = window.__pdfContactDebug || [];
    window.__pdfContactDebug.push({
      file: fileHandle.name,
      textLength: text.length,
      lineCount: lines.length,
      formFieldCount: formValues.length,
      firstLines: lines.slice(0, 40),
      contacts,
    });
  }
  return contacts;
}

export async function extractContactFromPdfFile(fileHandle) {
  const all = await extractAllContactsFromPdfFile(fileHandle);
  return all[0] || { prenom: '', nom: '', tel: '', mail: '' };
}
