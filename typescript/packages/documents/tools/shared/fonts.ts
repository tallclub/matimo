/**
 * The fonts used for PDF text and PNG charts, shipped with the package so output is the same
 * on every machine.
 * Mirrors: python/packages/documents/src/matimo_documents/_fonts.py
 */

import path from 'path';
import * as fontkit from 'fontkit';
import folder from './font-folder.cjs';
import { invalid } from './files.js';

const FILES = {
  regular: 'DejaVuSans.ttf',
  bold: 'DejaVuSans-Bold.ttf',
  italic: 'DejaVuSans-Oblique.ttf',
  boldItalic: 'DejaVuSans-BoldOblique.ttf',
  mono: 'DejaVuSansMono.ttf',
};
export type Face = keyof typeof FILES;
export const FACES = Object.keys(FILES) as Face[];

// Right-to-left scripts would be drawn backwards and unjoined, so they are refused.
const RIGHT_TO_LEFT = [
  [0x0590, 0x08ff],
  [0xfb1d, 0xfdff],
  [0xfe70, 0xfeff],
];

export function fontPath(face: Face): string {
  return path.join(folder, FILES[face]);
}

const loaded = new Map<Face, { hasGlyphForCodePoint(code: number): boolean }>();

function covers(face: Face, code: number): boolean {
  let font = loaded.get(face);
  if (!font) {
    font = fontkit.openSync(fontPath(face)) as { hasGlyphForCodePoint(code: number): boolean };
    loaded.set(face, font);
  }
  return font.hasGlyphForCodePoint(code);
}

/** Refuse text the font cannot draw, instead of writing empty boxes. */
export function checkCharacters(text: string, face: Face, output: string, instead: string): void {
  for (const ch of text) {
    const code = ch.codePointAt(0) as number;
    // Line ends, tabs and the invisible joiners and variation selectors draw nothing.
    if (ch === '\n' || ch === '\t' || code === 0x200c || code === 0x200d || code === 0xfe0f) {
      continue;
    }
    if (RIGHT_TO_LEFT.some(([a, b]) => code >= a && code <= b) || !covers(face, code)) {
      const point = code.toString(16).toUpperCase().padStart(4, '0');
      throw invalid(`Character not supported in ${output}`, {
        character: ch,
        reason: `"${ch}" (U+${point}) cannot be shown: ${output} output covers Latin, Greek and Cyrillic text, not scripts such as Devanagari, Arabic or Chinese. ${instead}`,
      });
    }
  }
}
