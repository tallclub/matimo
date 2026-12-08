/**
 * presentation_create tool
 * Mirrors: python/packages/documents/src/matimo_documents/tools/presentation_create/executor.py
 */

import path from 'path';
import {
  checkNotExisting,
  hasControlCharacters,
  invalid,
  resolvePath,
  saveFile,
} from '../shared/files.js';
import { loadImage } from '../shared/images.js';
import { overflow, paginate, renderPptx, type Slide } from '../shared/pptx.js';

const MAX_SLIDES = 100;
const MAX_BULLETS = 200;
const MAX_ROWS = 200;
const MAX_COLUMNS = 10;
const MAX_TEXT = 1000;
const MAX_NOTES = 10_000;
const KEYS = ['title', 'subtitle', 'bullets', 'table', 'image', 'notes'];
// What models tend to call these, so the message can name the right key.
const OTHER_NAMES: Record<string, string> = {
  content: 'bullets',
  body: 'bullets',
  text: 'bullets',
  points: 'bullets',
  bulletPoints: 'bullets',
  heading: 'title',
  speakerNotes: 'notes',
  speaker_notes: 'notes',
  images: 'image',
  imagePath: 'image',
  rows: 'table',
};

interface Params {
  filePath: string;
  slides: unknown;
  overwrite?: boolean;
}

function wrong(number: number, reason: string) {
  return invalid('Invalid slide', { slide: number, reason: `Slide ${number}: ${reason}` });
}

function text(value: unknown, number: number, name: string, max = MAX_TEXT): string {
  if (typeof value !== 'string' || value.length > max || hasControlCharacters(value)) {
    throw wrong(number, `${name} must be text of ${max} characters at most.`);
  }
  return value.replace(/\r\n?/g, '\n');
}

function cell(value: unknown, number: number): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return text(value, number, 'each table cell');
}

function bullets(value: unknown, number: number): Slide['bullets'] {
  if (!Array.isArray(value)) {
    throw wrong(number, 'bullets must be a list of strings, such as ["First","Second"].');
  }
  const out = value.flatMap((item) =>
    text(item, number, 'each bullet')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => ({
        level: /^( {2}|\t)/.test(line) ? 1 : 0,
        text: line.trim().replace(/^[-*•]\s+/, ''),
      }))
  );
  if (out.length > MAX_BULLETS) {
    throw wrong(number, `it has ${out.length} bullets; split it into several slides.`);
  }
  return out;
}

function table(value: unknown, number: number): string[][] {
  const shape = 'table must be a list of rows, such as [["Name","Qty"],["Pen",12]].';
  if (!Array.isArray(value) || !value.every(Array.isArray)) throw wrong(number, shape);
  const rows = value as unknown[][];
  if (!rows.length) return [];
  const columns = Math.max(...rows.map((row) => row.length));
  if (!columns) throw wrong(number, shape);
  if (rows.length > MAX_ROWS || columns > MAX_COLUMNS) {
    throw wrong(
      number,
      `its table is ${rows.length} rows by ${columns} columns; the limit is ${MAX_ROWS} by ${MAX_COLUMNS}. Split it over several slides.`
    );
  }
  return rows.map((row) => Array.from({ length: columns }, (_, i) => cell(row[i], number)));
}

function slide(value: unknown, number: number, folder: string): Slide[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw wrong(number, 'each slide is an object, such as {"title":"Plan","bullets":["One"]}.');
  }
  const given = Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(
      ([, v]) => v !== null && v !== undefined && v !== ''
    )
  );
  const unknown = Object.keys(given).find((key) => !KEYS.includes(key));
  if (unknown !== undefined) {
    const meant = Object.prototype.hasOwnProperty.call(OTHER_NAMES, unknown)
      ? ` Use "${OTHER_NAMES[unknown]}".`
      : '';
    throw wrong(number, `unknown key "${unknown}".${meant} The keys are ${KEYS.join(', ')}.`);
  }
  if (!('title' in given)) throw wrong(number, 'title is required.');
  const result: Slide = {
    title: text(given.title, number, 'title').replace(/\n/g, ' '),
    subtitle: 'subtitle' in given ? text(given.subtitle, number, 'subtitle', 300) : '',
    bullets: 'bullets' in given ? bullets(given.bullets, number) : [],
    table: 'table' in given ? table(given.table, number) : [],
    imageName: '',
    notes: 'notes' in given ? text(given.notes, number, 'notes', MAX_NOTES) : '',
  };
  if (result.table.length && (result.bullets.length || 'image' in given)) {
    throw wrong(number, 'a table needs a slide of its own, without bullets or image.');
  }
  if (result.subtitle && (result.bullets.length || result.table.length || 'image' in given)) {
    throw wrong(number, 'subtitle is for a title slide with nothing else. Use a bullet instead.');
  }
  if ('image' in given) {
    const source = text(given.image, number, 'image');
    result.picture = loadImage(source, folder);
    result.imageName = path.basename(source);
  }
  const pages = paginate(result);
  for (const page of pages) {
    const problem = overflow(page);
    if (problem) throw wrong(number, `${problem}.`);
  }
  return pages;
}

export default async function presentationCreate(params: Params) {
  const resolved = resolvePath(params.filePath, 'filePath', ['.pptx']);
  const { slides } = params;
  if (!Array.isArray(slides) || slides.length === 0 || slides.length > MAX_SLIDES) {
    throw invalid('Invalid slides', {
      reason: `slides must be a list of 1 to ${MAX_SLIDES} slides, such as [{"title":"Plan","bullets":["One"]}].`,
    });
  }
  checkNotExisting(
    resolved,
    params.overwrite === true,
    ' The new file holds only the slides in this call, so send the whole deck at once.'
  );
  const pages = slides.map((value, i) => slide(value, i + 1, path.dirname(resolved)));
  const built = pages.flat();
  if (built.length > MAX_SLIDES) {
    throw invalid('Invalid slides', {
      reason: `The content takes ${built.length} slides and the limit is ${MAX_SLIDES}. Use less text or several files.`,
    });
  }
  const data = await renderPptx(built);
  saveFile(resolved, data);
  const warnings = pages.flatMap((group, i) =>
    group.length > 1
      ? [`Slide ${i + 1} did not fit and was split into ${group.length} slides.`]
      : []
  );
  return {
    success: true,
    filePath: resolved,
    slideCount: built.length,
    bytes: data.length,
    ...(warnings.length ? { warnings } : {}),
  };
}
