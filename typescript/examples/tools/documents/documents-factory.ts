/**
 * Document and chart tools, called directly. Needs no API key.
 *
 *   pnpm documents:factory
 *
 * Give a .pptx path as an argument to also read its slides.
 *
 * Everything happens in a temporary folder. Approval is granted automatically here because the
 * script only touches that folder; in your own code, ask a person.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance } from '@matimo/core';

async function main() {
  const deck = process.argv[2] ? path.resolve(process.argv[2]) : undefined;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-documents-'));
  process.env.MATIMO_FILE_ROOTS = deck ? [dir, path.dirname(deck)].join(path.delimiter) : dir;
  const matimo = await MatimoInstance.init({ autoDiscover: true, onApproval: async () => true });
  const run = async (tool: string, params: Record<string, unknown>) =>
    (await matimo.execute(tool, params)) as Record<string, any>;

  try {
    const report = path.join(dir, 'report.docx');
    const markdown = '# Sales\n\nDue **next week**.\n\n| Item | Qty |\n| --- | --- |\n| Pen | 12 |';
    const created = await run('document_create', { filePath: report, markdown });
    console.info(`document_create: ${created.format}, ${created.bytes} bytes`);

    const replaced = await run('document_replace_text', {
      filePath: report,
      oldText: 'next week',
      newText: 'on Friday',
    });
    console.info(`document_replace_text: ${replaced.replacements} replacement`);

    const pdf = await run('document_create', { filePath: path.join(dir, 'report.pdf'), markdown });
    console.info(`document_create: ${pdf.format}, ${pdf.bytes} bytes`);

    const chart = await run('chart_create', {
      filePath: path.join(dir, 'sales.svg'),
      chartType: 'bar',
      labels: ['Pen', 'Ink', 'Pad'],
      series: [[12, 3, 7]],
      title: 'Units sold',
    });
    console.info(`chart_create: ${chart.bytes} bytes`);

    if (deck) {
      const slides = await run('presentation_extract', { filePath: deck });
      console.info(`presentation_extract: ${slides.slideCount} slides`);
      console.info(JSON.stringify(slides.slides[0] ?? {}));
    } else {
      console.info('presentation_extract: skipped, no .pptx path given');
    }
  } finally {
    await matimo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
