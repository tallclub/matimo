/**
 * Turn Markdown blocks into DOCX or PDF.
 * Mirrors: python/packages/documents/src/matimo_documents/_render.py
 */

import {
  AlignmentType,
  Document,
  HeadingLevel,
  LevelFormat,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import PDFDocument from 'pdfkit';
import { allText, type Block, type Run } from './markdown.js';
import { invalid } from './files.js';

const HEADINGS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
];

function textRuns(runs: Run[], extra: { bold?: boolean; italics?: boolean } = {}): TextRun[] {
  return runs.flatMap((run) =>
    run.text.split('\n').map(
      (line, i) =>
        new TextRun({
          text: line,
          bold: run.bold || extra.bold,
          italics: run.italic || extra.italics,
          ...(run.code && { font: 'Courier New' }),
          ...(i > 0 && { break: 1 }),
        })
    )
  );
}

export async function renderDocx(blocks: Block[], title?: string): Promise<Buffer> {
  const children: (Paragraph | Table)[] = [];
  if (title) children.push(new Paragraph({ text: title, heading: HeadingLevel.TITLE }));
  for (const block of blocks) {
    if (block.type === 'heading') {
      children.push(
        new Paragraph({ heading: HEADINGS[block.level - 1], children: textRuns(block.runs) })
      );
    } else if (block.type === 'paragraph') {
      children.push(new Paragraph({ children: textRuns(block.runs) }));
    } else if (block.type === 'quote') {
      children.push(
        new Paragraph({ indent: { left: 720 }, children: textRuns(block.runs, { italics: true }) })
      );
    } else if (block.type === 'item') {
      children.push(
        new Paragraph({
          numbering: {
            reference: block.ordered ? 'numbers' : 'bullets',
            level: block.level,
            // Each Markdown list numbers from one again.
            instance: block.list,
          },
          children: textRuns(block.runs),
        })
      );
    } else if (block.type === 'code') {
      for (const line of block.text.split('\n')) {
        children.push(
          new Paragraph({ children: [new TextRun({ text: line, font: 'Courier New', size: 18 })] })
        );
      }
    } else if (block.type === 'rule') {
      children.push(new Paragraph({ thematicBreak: true }));
    } else {
      const row = (cells: Run[][], header: boolean) =>
        new TableRow({
          tableHeader: header,
          children: cells.map(
            (cell) =>
              new TableCell({
                children: [new Paragraph({ children: textRuns(cell, { bold: header }) })],
              })
          ),
        });
      children.push(
        new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          rows: [row(block.header, true), ...block.rows.map((cells) => row(cells, false))],
        }),
        new Paragraph({})
      );
    }
  }

  const levels = (
    format: (typeof LevelFormat)[keyof typeof LevelFormat],
    text: (n: number) => string
  ) =>
    [0, 1, 2].map((level) => ({
      level,
      format,
      text: text(level),
      alignment: AlignmentType.LEFT,
      style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
    }));
  const document = new Document({
    numbering: {
      config: [
        { reference: 'bullets', levels: levels(LevelFormat.BULLET, () => '•') },
        { reference: 'numbers', levels: levels(LevelFormat.DECIMAL, (n) => `%${n + 1}.`) },
      ],
    },
    sections: [{ children }],
  });
  return Packer.toBuffer(document);
}

// The characters of Windows-1252, which the standard PDF fonts can draw.
const PDF_EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';

function checkPdfText(texts: string[]): void {
  for (const text of texts) {
    for (const ch of text) {
      const code = ch.codePointAt(0) as number;
      const ok =
        ch === '\n' ||
        ch === '\t' ||
        (code >= 0x20 && code <= 0x7e) ||
        (code >= 0xa0 && code <= 0xff) ||
        PDF_EXTRA.includes(ch);
      if (!ok) {
        const point = code.toString(16).toUpperCase().padStart(4, '0');
        throw invalid('Character not supported in PDF', {
          character: ch,
          reason: `"${ch}" (U+${point}) cannot be shown: PDF output covers Latin characters only. Use a .docx path instead, or write it with Latin letters.`,
        });
      }
    }
  }
}

function font(run: Run, bold: boolean, italic: boolean): string {
  const b = bold || run.bold;
  const i = italic || run.italic;
  const family = run.code ? 'Courier' : 'Helvetica';
  const suffix = b && i ? '-BoldOblique' : b ? '-Bold' : i ? '-Oblique' : '';
  return `${family}${suffix}`;
}

export async function renderPdf(blocks: Block[], title?: string): Promise<Buffer> {
  checkPdfText([...allText(blocks), title ?? '']);
  const doc = new PDFDocument({ size: 'A4', margin: 56 });
  const chunks: Buffer[] = [];
  doc.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const write = (
    runs: Run[],
    { size = 11, bold = false, italic = false, indent = 0, prefix = '' } = {}
  ) => {
    const pieces = prefix ? [{ text: prefix }, ...runs] : runs;
    const x = doc.page.margins.left + indent;
    const width = doc.page.width - doc.page.margins.right - x;
    doc.fontSize(size);
    pieces.forEach((run, i) => {
      doc.font(font(run, bold, italic));
      const options = { continued: i < pieces.length - 1, width };
      if (i === 0) doc.text(run.text, x, doc.y, options);
      else doc.text(run.text, options);
    });
    doc.x = doc.page.margins.left;
    doc.moveDown(0.4);
  };

  if (title) write([{ text: title }], { size: 22, bold: true });
  const counters = new Map<string, number>();
  for (const block of blocks) {
    if (block.type === 'heading') {
      write(block.runs, { size: [18, 15, 13, 12, 11, 11][block.level - 1], bold: true });
    } else if (block.type === 'paragraph') {
      write(block.runs);
    } else if (block.type === 'quote') {
      write(block.runs, { italic: true, indent: 24 });
    } else if (block.type === 'item') {
      const key = `${block.list}:${block.level}`;
      const n = (counters.get(key) ?? 0) + 1;
      counters.set(key, n);
      write(block.runs, {
        indent: 18 * (block.level + 1),
        prefix: block.ordered ? `${n}. ` : '• ',
      });
    } else if (block.type === 'code') {
      write([{ text: block.text, code: true }], { size: 9, indent: 12 });
    } else if (block.type === 'rule') {
      const y = doc.y;
      doc
        .moveTo(doc.page.margins.left, y)
        .lineTo(doc.page.width - doc.page.margins.right, y)
        .stroke();
      doc.moveDown(0.8);
    } else {
      const plain = (cell: Run[]) => cell.map((run) => run.text).join('');
      doc.font('Helvetica').fontSize(10);
      doc.table({
        defaultStyle: { padding: 4 },
        data: [
          block.header.map((cell) => ({ text: plain(cell), font: { src: 'Helvetica-Bold' } })),
          ...block.rows.map((row) => row.map(plain)),
        ],
      });
      doc.x = doc.page.margins.left;
      doc.moveDown(0.6);
    }
  }
  doc.end();
  return done;
}
