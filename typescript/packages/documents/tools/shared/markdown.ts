/**
 * Markdown as a flat list of blocks, so DOCX and PDF are built from the same thing.
 * Mirrors: python/packages/documents/src/matimo_documents/_markdown.py
 */

import { marked, type Token, type Tokens } from 'marked';

import { isRemote } from './images.js';

export interface Run {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
}

export type Block =
  | { type: 'heading'; level: number; runs: Run[] }
  | { type: 'paragraph'; runs: Run[] }
  | { type: 'quote'; runs: Run[] }
  | { type: 'item'; ordered: boolean; level: number; list: number; runs: Run[] }
  | { type: 'table'; header: Run[][]; rows: Run[][][] }
  | { type: 'code'; text: string }
  | { type: 'image'; source: string; alt: string }
  | { type: 'rule' };

type Style = Omit<Run, 'text'>;

function address(href: string): string {
  try {
    return decodeURI(href);
  } catch {
    return href;
  }
}

function inline(tokens: Token[] | undefined, skipped: string[], style: Style = {}): Run[] {
  const runs: Run[] = [];
  for (const token of tokens ?? []) {
    const t = token as Tokens.Generic;
    if (t.type === 'strong') runs.push(...inline(t.tokens, skipped, { ...style, bold: true }));
    else if (t.type === 'em') runs.push(...inline(t.tokens, skipped, { ...style, italic: true }));
    else if (t.type === 'codespan') runs.push({ ...style, code: true, text: t.text as string });
    else if (t.type === 'link') {
      const label = inline(t.tokens, skipped, style);
      runs.push(...label);
      // A printed page cannot be clicked, so show the address too.
      if (label.map((r) => r.text).join('') !== t.href) {
        runs.push({ ...style, text: ` (${t.href as string})` });
      }
    } else if (t.type === 'br') runs.push({ ...style, text: '\n' });
    // An image that cannot be placed here is replaced by its description.
    else if (t.type === 'image') {
      skipped.push(address(t.href as string));
      runs.push({ ...style, text: t.text as string });
    } else if (t.tokens?.length) runs.push(...inline(t.tokens, skipped, style));
    else {
      const text = (t.type === 'html' ? t.raw : ((t.text as string) ?? t.raw)) ?? '';
      runs.push({ ...style, text: t.type === 'text' ? text.replace(/\n/g, ' ') : text });
    }
  }
  return runs;
}

// Models often leave out the angle brackets that Markdown needs around a path with spaces.
const SPACED_IMAGE = /(!\[[^\]\n]*\]\()[ \t]*([^<>()\n"']*\s[^<>()\n"']*\.(?:png|jpe?g))[ \t]*\)/gi;
const CODE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/;

/** Make image paths readable as Markdown, leaving code as it is. */
function tidyImages(source: string): string {
  return source
    .split(CODE)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(SPACED_IMAGE, '$1<$2>)')
            // A backslash escapes in Markdown, so write Windows drive paths with slashes.
            .replace(
              /(!\[[^\]\n]*\]\(<?)([a-z]:\\[^)>\n]*)/gi,
              (_, start: string, file: string) => `${start}${file.replace(/\\/g, '/')}`
            )
    )
    .join('');
}

/** The blocks, and the images that were written as their description only. */
export function parseMarkdown(source: string, skipped: string[] = []): Block[] {
  const blocks: Block[] = [];
  let lists = 0;

  // A paragraph is split around its local images, so each can be placed on its own.
  function paragraph(tokens: Token[], type: 'paragraph' | 'quote'): void {
    let pending: Token[] = [];
    let images = 0;
    const flush = () => {
      const runs = inline(pending, skipped);
      pending = [];
      if (!images || runs.some((run) => run.text.trim())) blocks.push({ type, runs });
    };
    for (const token of tokens) {
      const t = token as Tokens.Generic;
      if (t.type === 'image' && !isRemote(t.href as string)) {
        images += 1;
        if (pending.length) flush();
        blocks.push({ type: 'image', source: address(t.href as string), alt: t.text as string });
      } else pending.push(token);
    }
    if (pending.length || !images) flush();
  }

  function walkList(list: Tokens.List, level: number, id: number): void {
    for (const item of list.items) {
      const runs: Run[] = [];
      const nested: Tokens.List[] = [];
      for (const child of item.tokens) {
        if (child.type === 'list') nested.push(child as Tokens.List);
        else if (child.type !== 'space') {
          if (runs.length) runs.push({ text: '\n' });
          runs.push(...inline((child as Tokens.Generic).tokens ?? [child], skipped));
        }
      }
      blocks.push({
        type: 'item',
        ordered: list.ordered,
        level: Math.min(level, 2),
        list: id,
        runs,
      });
      for (const child of nested) walkList(child, level + 1, child.ordered ? ++lists : id);
    }
  }

  function walk(tokens: Token[], quoted: boolean): void {
    for (const token of tokens) {
      const t = token as Tokens.Generic;
      if (t.type === 'heading') {
        const runs = inline(t.tokens, skipped);
        blocks.push({ type: 'heading', level: t.depth as number, runs });
      } else if (t.type === 'paragraph' || t.type === 'text') {
        paragraph(t.tokens ?? [token], quoted ? 'quote' : 'paragraph');
      } else if (t.type === 'list') {
        walkList(token as Tokens.List, 0, ++lists);
      } else if (t.type === 'table') {
        const table = token as Tokens.Table;
        blocks.push({
          type: 'table',
          header: table.header.map((cell) => inline(cell.tokens, skipped)),
          rows: table.rows.map((row) => row.map((cell) => inline(cell.tokens, skipped))),
        });
      } else if (t.type === 'code') {
        blocks.push({ type: 'code', text: t.text as string });
      } else if (t.type === 'blockquote') {
        walk(t.tokens ?? [], true);
      } else if (t.type === 'hr') {
        blocks.push({ type: 'rule' });
      } else if (t.type === 'html') {
        blocks.push({ type: 'paragraph', runs: [{ text: t.raw.trim() }] });
      }
    }
  }

  walk(marked.lexer(tidyImages(source)), false);
  return blocks;
}
