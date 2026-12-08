/**
 * document_create tool
 * Mirrors: python/packages/documents/src/matimo_documents/tools/document_create/executor.py
 */

import path from 'path';
import {
  checkNotExisting,
  hasControlCharacters,
  invalid,
  resolvePath,
  saveFile,
} from '../shared/files.js';
import { parseMarkdown } from '../shared/markdown.js';
import { renderDocx, renderPdf, type Pictures } from '../shared/render.js';
import { loadImage, MAX_IMAGES } from '../shared/images.js';

const MAX_MARKDOWN = 500_000;

interface Params {
  filePath: string;
  markdown: string;
  title?: string;
  overwrite?: boolean;
}

export default async function documentCreate(params: Params) {
  const { markdown, title, overwrite = false } = params;
  const resolved = resolvePath(params.filePath, 'filePath', ['.docx', '.pdf']);
  if (typeof markdown !== 'string' || !markdown.trim()) {
    throw invalid('Missing required parameter', { reason: 'markdown is required' });
  }
  if (markdown.length > MAX_MARKDOWN) {
    throw invalid('Content too long', {
      characters: markdown.length,
      max: MAX_MARKDOWN,
      reason: `markdown has ${markdown.length} characters and the limit is ${MAX_MARKDOWN}. Split it into several documents.`,
    });
  }
  if (hasControlCharacters(markdown) || hasControlCharacters(title ?? '')) {
    throw invalid('Invalid content', {
      reason: 'Remove the control characters from markdown and title.',
    });
  }
  checkNotExisting(resolved, overwrite === true);

  const format = path.extname(resolved).slice(1).toLowerCase();
  const skipped: string[] = [];
  const blocks = parseMarkdown(markdown.replace(/\r\n?/g, '\n'), skipped);
  const sources = blocks.flatMap((block) => (block.type === 'image' ? [block.source] : []));
  if (sources.length > MAX_IMAGES) {
    throw invalid('Too many images', {
      reason: `markdown has ${sources.length} images and the limit is ${MAX_IMAGES}.`,
    });
  }
  const pictures: Pictures = new Map(
    sources.map((source) => [source, loadImage(source, path.dirname(resolved))])
  );
  const render = format === 'pdf' ? renderPdf : renderDocx;
  const data = await render(blocks, pictures, title);
  saveFile(resolved, data);
  return {
    success: true,
    filePath: resolved,
    format,
    bytes: data.length,
    images: sources.length,
    ...(skipped.length
      ? {
          warnings: [
            `Not embedded, the description was written instead: ${skipped.join(', ')}. Only local PNG or JPEG files in ordinary paragraphs are placed, not those in headings, lists, tables or links.`,
          ],
        }
      : {}),
  };
}
