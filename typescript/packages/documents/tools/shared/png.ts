/**
 * Draw the chart SVG as a PNG, with the shipped font so every machine gives the same picture.
 * Mirrors: python/packages/documents/src/matimo_documents/_png.py
 */

import { Resvg } from '@resvg/resvg-js';
import { checkCharacters, fontPath } from './fonts.js';

// Twice the size of the SVG, so text stays sharp on slides and in print.
const ZOOM = 2;

export function renderPng(svg: string, texts: string[]): Buffer {
  for (const text of texts) {
    checkCharacters(text, 'regular', 'PNG', 'Use a path ending in .svg instead.');
  }
  const renderer = new Resvg(svg, {
    font: {
      loadSystemFonts: false,
      fontFiles: [fontPath('regular')],
      defaultFontFamily: 'DejaVu Sans',
      sansSerifFamily: 'DejaVu Sans',
    },
    fitTo: { mode: 'zoom', value: ZOOM },
  });
  return renderer.render().asPng();
}
