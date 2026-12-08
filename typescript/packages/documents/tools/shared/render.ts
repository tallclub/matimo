/**
 * Turn Markdown blocks into DOCX or PDF.
 * Mirrors: python/packages/documents/src/matimo_documents/_render.py
 */

import {
  AlignmentType,
  Document,
  HeadingLevel,
  ImageRun,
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
import type { Block, Run } from './markdown.js';
import { checkCharacters, FACES, fontPath, type Face } from './fonts.js';
import { fit, type Picture } from './images.js';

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

export type Pictures = Map<string, Picture>;

export async function renderDocx(
  blocks: Block[],
  pictures: Pictures,
  title?: string
): Promise<Buffer> {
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
    } else if (block.type === 'image') {
      const picture = pictures.get(block.source) as Picture;
      // Pixels at 96 to the inch: the page takes a little over six inches.
      const transformation = fit(picture, 600, 800);
      children.push(
        new Paragraph({
          children: [
            new ImageRun({
              type: picture.type,
              data: picture.data,
              transformation,
              altText: { name: block.alt, title: block.alt, description: block.alt },
            }),
          ],
        })
      );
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

const PDF_INSTEAD = 'Use a .docx path instead.';

function face(run: Run, bold: boolean, italic: boolean): Face {
  if (run.code) return 'mono';
  const b = bold || run.bold;
  const i = italic || run.italic;
  return b && i ? 'boldItalic' : b ? 'bold' : i ? 'italic' : 'regular';
}

export async function renderPdf(
  blocks: Block[],
  pictures: Pictures,
  title?: string
): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A4', margin: 56, font: fontPath('regular') });
  for (const name of FACES) doc.registerFont(name, fontPath(name));
  const chunks: Buffer[] = [];
  doc.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  const checked = (text: string, using: Face) => {
    checkCharacters(text, using, 'PDF', PDF_INSTEAD);
    return text.replace(/\t/g, '    ');
  };

  const write = (
    runs: Run[],
    { size = 11, bold = false, italic = false, indent = 0, prefix = '' } = {}
  ) => {
    const pieces = prefix ? [{ text: prefix }, ...runs] : runs;
    const x = doc.page.margins.left + indent;
    const width = doc.page.width - doc.page.margins.right - x;
    doc.fontSize(size);
    pieces.forEach((run, i) => {
      const using = face(run, bold, italic);
      const text = checked(run.text, using);
      doc.font(using);
      const options = { continued: i < pieces.length - 1, width };
      if (i === 0) doc.text(text, x, doc.y, options);
      else doc.text(text, options);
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
    } else if (block.type === 'image') {
      const picture = pictures.get(block.source) as Picture;
      const room = doc.page.width - doc.page.margins.left - doc.page.margins.right;
      const tallest = doc.page.height - doc.page.margins.top - doc.page.margins.bottom;
      // Pixels at 96 to the inch are three quarters of a point.
      const { width, height } = fit(
        { ...picture, width: picture.width * 0.75, height: picture.height * 0.75 },
        room,
        tallest
      );
      if (doc.y + height > doc.page.height - doc.page.margins.bottom) doc.addPage();
      const y = doc.y;
      doc.image(picture.data, doc.page.margins.left, y, { width, height });
      doc.x = doc.page.margins.left;
      doc.y = y + height;
      doc.moveDown(0.6);
    } else if (block.type === 'rule') {
      const y = doc.y;
      doc
        .moveTo(doc.page.margins.left, y)
        .lineTo(doc.page.width - doc.page.margins.right, y)
        .stroke();
      doc.moveDown(0.8);
    } else {
      const plain = (cell: Run[], using: Face) =>
        checked(cell.map((run) => run.text).join(''), using);
      doc.font('regular').fontSize(10);
      doc.table({
        defaultStyle: { padding: 4 },
        data: [
          block.header.map((cell) => ({
            text: plain(cell, 'bold'),
            font: { src: fontPath('bold') },
          })),
          ...block.rows.map((row) => row.map((cell) => plain(cell, 'regular'))),
        ],
      });
      doc.x = doc.page.margins.left;
      doc.moveDown(0.6);
    }
  }
  doc.end();
  return done;
}
