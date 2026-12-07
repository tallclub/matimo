/**
 * document_replace_text tool
 * Mirrors: python/packages/documents/src/matimo_documents/tools/document_replace_text/executor.py
 */

import {
  decodeXml,
  encodeXml,
  hasControlCharacters,
  invalid,
  openArchive,
  resolvePath,
  saveFile,
} from '../shared/files.js';

const TEXT_PARTS = /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/;
// Paragraph starts and ends, things that interrupt text, and the text itself.
const TOKENS =
  /<w:p(?=[ >\/])[^>]*?(\/?)>|<\/w:p>|<w:(?:tab|br|cr)(?=[ \/>])[^>]*>|<w:t(?=[ >\/])[^>]*?(?:\/>|>([^<]*)<\/w:t>)/g;

interface Piece {
  start: number;
  end: number;
  text: string;
}

/** Runs of text that read as one line: split at paragraph edges, tabs and breaks. */
function lines(xml: string): Piece[][] {
  const done: Piece[][] = [];
  const open: Piece[][] = [[]];
  for (const match of xml.matchAll(TOKENS)) {
    const [token, selfClosing, content] = match;
    const current = open[open.length - 1];
    if (token === '</w:p>') {
      done.push(open.pop() ?? []);
      if (!open.length) open.push([]);
    } else if (token.startsWith('<w:t>') || token.startsWith('<w:t ') || token === '<w:t/>') {
      if (content !== undefined) {
        current.push({
          start: match.index,
          end: match.index + token.length,
          text: decodeXml(content),
        });
      }
    } else if (/^<w:p[ >\/]/.test(token)) {
      if (!selfClosing) open.push([]);
    } else {
      done.push(current.splice(0));
    }
  }
  return [...done, ...open].filter((line) => line.length);
}

function positions(text: string, wanted: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + wanted.length)) {
    found.push(at);
  }
  return found;
}

/** Put newText where each match was: in the first piece, and cut the rest of the match out. */
function replaceInLine(line: Piece[], matches: number[], oldLength: number, newText: string): void {
  const texts = line.map((piece) => piece.text);
  const offsets: number[] = [];
  texts.reduce((total, text, i) => {
    offsets[i] = total;
    return total + text.length;
  }, 0);
  // Right to left, so earlier offsets stay true.
  for (const at of [...matches].reverse()) {
    const end = at + oldLength;
    for (let i = line.length - 1; i >= 0; i--) {
      const from = offsets[i];
      const to = from + line[i].text.length;
      if (to <= at || from >= end) continue;
      const head = texts[i].slice(0, Math.max(at - from, 0));
      const tail = texts[i].slice(Math.max(end - from, 0));
      const isFirst = at >= from;
      texts[i] = head + (isFirst ? newText : '') + tail;
    }
  }
  line.forEach((piece, i) => (piece.text = texts[i]));
}

const SAME: Record<string, string> = {
  '\u2018': "'",
  '\u2019': "'",
  '\u201c': '"',
  '\u201d': '"',
  '\u00a0': ' ',
  '\u2013': '-',
  '\u2014': '-',
};

/** Ignore capitals, curly quotes, long dashes and non-breaking spaces, keeping the length. */
function fold(text: string): string {
  let out = '';
  for (const ch of text) {
    const lower = (SAME[ch] ?? ch).toLowerCase();
    out += lower.length === ch.length ? lower : ch;
  }
  return out;
}

/** Why nothing matched, and the closest thing the document does say. */
function whyNotFound(texts: string[], oldText: string): string {
  const wanted = fold(oldText);
  const near = new Set<string>();
  for (const text of texts) {
    for (const at of positions(fold(text), wanted)) near.add(text.slice(at, at + oldText.length));
  }
  if (near.size) {
    const forms = [...near]
      .slice(0, 3)
      .map((form) => `"${form}"`)
      .join(' or ');
    return `There is no exact match, but the document has ${forms} (different capitals, quotes, dashes or spaces). Call again with that as oldText.`;
  }
  return /[\r\n\t]/.test(oldText)
    ? 'A match cannot span paragraphs, tabs or line breaks. Replace one line at a time.'
    : 'Read the document with extract_from_file and copy the text exactly; a match cannot span paragraphs.';
}

interface Params {
  filePath: string;
  oldText: string;
  newText: string;
  replaceAll?: boolean;
  outputPath?: string;
}

export default async function documentReplaceText(params: Params) {
  const { oldText, newText, replaceAll = false } = params;
  const resolved = resolvePath(params.filePath, 'filePath', ['.docx']);
  const target = params.outputPath
    ? resolvePath(params.outputPath, 'outputPath', ['.docx'])
    : resolved;
  if (typeof oldText !== 'string' || !oldText) {
    throw invalid('Missing required parameter', { reason: 'oldText is required' });
  }
  if (typeof newText !== 'string') {
    throw invalid('Missing required parameter', { reason: 'newText is required' });
  }
  if (/[\r\n\t]/.test(newText) || hasControlCharacters(newText)) {
    throw invalid('Invalid newText', {
      reason:
        'newText cannot hold line breaks, tabs or control characters. Replace one paragraph at a time.',
    });
  }

  const archive = await openArchive(resolved, '.docx', 'word/document.xml');
  const parts: { name: string; xml: string; found: { line: Piece[]; at: number[] }[] }[] = [];
  let total = 0;
  const texts: string[] = [];
  for (const name of Object.keys(archive.files)
    .filter((n) => TEXT_PARTS.test(n))
    .sort()) {
    const xml = await archive.files[name].async('string');
    const found = lines(xml)
      .map((line) => {
        const text = line.map((p) => p.text).join('');
        texts.push(text);
        return { line, at: positions(text, oldText) };
      })
      .filter((entry) => entry.at.length);
    total += found.reduce((sum, entry) => sum + entry.at.length, 0);
    if (found.length) parts.push({ name, xml, found });
  }
  if (total === 0) {
    throw invalid('Text not found', {
      oldText: oldText.slice(0, 200),
      reason: whyNotFound(texts, oldText),
    });
  }
  if (total > 1 && !replaceAll) {
    throw invalid('Text occurs more than once', {
      occurrences: total,
      reason: `It occurs ${total} times. Set replaceAll to true to change every one, or include more of the surrounding text.`,
    });
  }

  for (const part of parts) {
    const changed: Piece[] = [];
    for (const { line, at } of part.found) {
      const before = line.map((p) => p.text);
      replaceInLine(line, at, oldText.length, newText);
      changed.push(...line.filter((p, i) => p.text !== before[i]));
    }
    let xml = part.xml;
    for (const piece of changed.sort((a, b) => b.start - a.start)) {
      const open = xml.slice(piece.start, xml.indexOf('>', piece.start) + 1);
      const tag = open.includes('xml:space=') ? open : `${open.slice(0, -1)} xml:space="preserve">`;
      xml = `${xml.slice(0, piece.start)}${tag}${encodeXml(piece.text)}</w:t>${xml.slice(piece.end)}`;
    }
    archive.file(part.name, xml);
  }
  saveFile(target, await archive.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  return { success: true, filePath: target, replacements: total };
}
