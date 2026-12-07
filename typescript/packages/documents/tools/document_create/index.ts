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
import { renderDocx, renderPdf } from '../shared/render.js';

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
  const blocks = parseMarkdown(markdown.replace(/\r\n?/g, '\n'));
  const data = format === 'pdf' ? await renderPdf(blocks, title) : await renderDocx(blocks, title);
  saveFile(resolved, data);
  const images = /!\[[^\]]*\]\([^)]*\)/.test(markdown);
  return {
    success: true,
    filePath: resolved,
    format,
    bytes: data.length,
    ...(images
      ? { warnings: ['Images were not embedded; their alt text was written instead.'] }
      : {}),
  };
}
