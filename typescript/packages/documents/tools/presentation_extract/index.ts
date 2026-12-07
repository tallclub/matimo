/**
 * presentation_extract tool
 * Mirrors: python/packages/documents/src/matimo_documents/tools/presentation_extract/executor.py
 */

import path from 'path';
import type JSZip from 'jszip';
import { decodeXml, openArchive, resolvePath } from '../shared/files.js';

const MAX_CHARACTERS = 200_000;

async function read(archive: JSZip, name: string): Promise<string> {
  return (await archive.file(name)?.async('string')) ?? '';
}

/** Relationship id and type to target part, for one part. */
async function relations(archive: JSZip, part: string) {
  const directory = path.posix.dirname(part);
  const xml = await read(archive, `${directory}/_rels/${path.posix.basename(part)}.rels`);
  return [...xml.matchAll(/<Relationship\b[^>]*>/g)].map(([tag]) => {
    const attribute = (name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] ?? '';
    const target = attribute('Target');
    return {
      id: attribute('Id'),
      type: attribute('Type'),
      target: target.startsWith('/') ? target.slice(1) : path.posix.join(directory, target),
    };
  });
}

/** The text of each paragraph, joining its runs. */
function paragraphs(xml: string): string[] {
  return [...xml.matchAll(/<a:p>[\s\S]*?<\/a:p>|<a:p [\s\S]*?<\/a:p>/g)]
    .map(([paragraph]) =>
      [...paragraph.matchAll(/<a:t>([^<]*)<\/a:t>|<a:br\b/g)]
        .map((m) => (m[1] === undefined ? '\n' : decodeXml(m[1])))
        .join('')
    )
    .filter((line) => line.trim());
}

function notesText(xml: string): string {
  // Only the notes box: the page also holds the slide number and a picture of the slide.
  return [...xml.matchAll(/<p:sp>[\s\S]*?<\/p:sp>/g)]
    .filter(([shape]) => /<p:ph\b[^>]*type="body"/.test(shape))
    .flatMap(([shape]) => paragraphs(shape))
    .join('\n');
}

export default async function presentationExtract(params: { filePath: string }) {
  const resolved = resolvePath(params.filePath, 'filePath', ['.pptx']);
  const archive = await openArchive(resolved, '.pptx', 'ppt/presentation.xml');
  const presentation = await read(archive, 'ppt/presentation.xml');
  const links = await relations(archive, 'ppt/presentation.xml');
  const order = [...presentation.matchAll(/<p:sldId\b[^>]*?r:id="([^"]*)"/g)].map((m) => m[1]);

  const slides: { number: number; text: string[]; notes: string }[] = [];
  let used = 0;
  let truncated = false;
  for (const id of order) {
    const part = links.find((link) => link.id === id)?.target;
    if (!part) continue;
    const text = paragraphs(await read(archive, part));
    const notesPart = (await relations(archive, part)).find((l) => l.type.endsWith('/notesSlide'));
    const notes = notesPart ? notesText(await read(archive, notesPart.target)) : '';
    used += text.join('').length + notes.length;
    if (used > MAX_CHARACTERS) {
      truncated = true;
      break;
    }
    slides.push({ number: slides.length + 1, text, notes });
  }
  return { success: true, filePath: resolved, slideCount: order.length, slides, truncated };
}
