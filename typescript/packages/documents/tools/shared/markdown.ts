/**
 * Markdown as a flat list of blocks, so DOCX and PDF are built from the same thing.
 * Mirrors: python/packages/documents/src/matimo_documents/_markdown.py
 */

import { marked, type Token, type Tokens } from 'marked';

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
  | { type: 'rule' };

type Style = Omit<Run, 'text'>;

function inline(tokens: Token[] | undefined, style: Style = {}): Run[] {
  const runs: Run[] = [];
  for (const token of tokens ?? []) {
    const t = token as Tokens.Generic;
    if (t.type === 'strong') runs.push(...inline(t.tokens, { ...style, bold: true }));
    else if (t.type === 'em') runs.push(...inline(t.tokens, { ...style, italic: true }));
    else if (t.type === 'codespan') runs.push({ ...style, code: true, text: t.text as string });
    else if (t.type === 'link') {
      const label = inline(t.tokens, style);
      runs.push(...label);
      // A printed page cannot be clicked, so show the address too.
      if (label.map((r) => r.text).join('') !== t.href) {
        runs.push({ ...style, text: ` (${t.href as string})` });
      }
    } else if (t.type === 'br') runs.push({ ...style, text: '\n' });
    // Images are not fetched: their description stands in for them.
    else if (t.type === 'image') runs.push({ ...style, text: t.text as string });
    else if (t.tokens?.length) runs.push(...inline(t.tokens, style));
    else {
      const text = (t.type === 'html' ? t.raw : ((t.text as string) ?? t.raw)) ?? '';
      runs.push({ ...style, text: t.type === 'text' ? text.replace(/\n/g, ' ') : text });
    }
  }
  return runs;
}

export function parseMarkdown(source: string): Block[] {
  const blocks: Block[] = [];
  let lists = 0;

  function walkList(list: Tokens.List, level: number, id: number): void {
    for (const item of list.items) {
      const runs: Run[] = [];
      const nested: Tokens.List[] = [];
      for (const child of item.tokens) {
        if (child.type === 'list') nested.push(child as Tokens.List);
        else if (child.type !== 'space') {
          if (runs.length) runs.push({ text: '\n' });
          runs.push(...inline((child as Tokens.Generic).tokens ?? [child]));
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
        blocks.push({ type: 'heading', level: t.depth as number, runs: inline(t.tokens) });
      } else if (t.type === 'paragraph' || t.type === 'text') {
        blocks.push({ type: quoted ? 'quote' : 'paragraph', runs: inline(t.tokens ?? [token]) });
      } else if (t.type === 'list') {
        walkList(token as Tokens.List, 0, ++lists);
      } else if (t.type === 'table') {
        const table = token as Tokens.Table;
        blocks.push({
          type: 'table',
          header: table.header.map((cell) => inline(cell.tokens)),
          rows: table.rows.map((row) => row.map((cell) => inline(cell.tokens))),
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

  walk(marked.lexer(source), false);
  return blocks;
}

/** Every piece of text in the document. */
export function allText(blocks: Block[]): string[] {
  return blocks.flatMap((block) => {
    if (block.type === 'code') return [block.text];
    if (block.type === 'rule') return [];
    if (block.type === 'table') {
      return [...block.header, ...block.rows.flat()].flat().map((run) => run.text);
    }
    return block.runs.map((run) => run.text);
  });
}
