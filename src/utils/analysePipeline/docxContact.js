/**
 * docxContact.js
 * Extraction PRENOM/NOM/TEL/MAIL depuis une fiche contact .docx
 * Réutilise extractContactFromText de pdfContact.
 */
import mammoth from 'mammoth/mammoth.browser';
import { extractAllContactsFromText, extractContactFromText } from './pdfContact.js';

/**
 * Texte d'un document Word ancien format (.doc, Word 97-2003), sans bibliothèque : le texte y est
 * stocké soit en octets (Windows-1252), soit en UTF-16. On garde les suites de caractères lisibles ;
 * les marques de fin de cellule et de paragraphe deviennent des retours à la ligne.
 */
export function texteDocBinaire(arrayBuffer) {
  const u8 = new Uint8Array(arrayBuffer);
  const lisible = c => (c >= 32 && c < 127) || (c >= 0xA0 && c < 0x250) || c === 9 || c === 0x2019 || c === 0x20AC;
  let a = '', b = '';
  for (let i = 0; i + 1 < u8.length; i += 2) {
    const c = u8[i] | (u8[i + 1] << 8);
    a += (c === 7 || c === 13 || c === 11) ? '\n' : lisible(c) ? String.fromCharCode(c) : '\u0000';
  }
  for (let i = 0; i < u8.length; i++) {
    const c = u8[i];
    b += (c === 7 || c === 13 || c === 11) ? '\n' : (c === 0x92 || c === 0x27) ? '\u2019' : ((c >= 32 && c < 127) || c >= 0xC0 || c === 9) ? String.fromCharCode(c) : '\u0000';
  }
  const morceaux = s => s.split('\u0000').filter(x => x.replace(/\s/g, '').length >= 3 && /[a-zA-Z0-9@]{2}/.test(x));
  return [...morceaux(a), ...morceaux(b)].join('\n');
}

export async function extractAllContactsFromDocxFile(fileHandle) {
  const file = await fileHandle.getFile();
  const arrayBuffer = await file.arrayBuffer();
  let text;
  if (/\.doc$/i.test(fileHandle.name || file.name || '')) text = texteDocBinaire(arrayBuffer);
  else {
    try { ({ value: text } = await mammoth.extractRawText({ arrayBuffer })); }
    catch { text = texteDocBinaire(arrayBuffer); } // .docx mal nommé ou endommagé
  }
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const contacts = extractAllContactsFromText(text, lines);
  if (typeof window !== 'undefined') {
    window.__docxContactDebug = window.__docxContactDebug || [];
    window.__docxContactDebug.push({
      file: fileHandle.name,
      textLength: text.length,
      lineCount: lines.length,
      firstLines: lines.slice(0, 40),
      contacts,
    });
  }
  return contacts;
}

export async function extractContactFromDocxFile(fileHandle) {
  const all = await extractAllContactsFromDocxFile(fileHandle);
  return all[0] || { prenom: '', nom: '', tel: '', mail: '' };
}
