/**
 * Document, presentation and chart tools, called directly. Needs no API key.
 *
 *   pnpm documents:factory
 *
 * Everything happens in a temporary folder. Approval is granted automatically here because the
 * script only touches that folder; in your own code, ask a person.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance } from '@matimo/core';

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-documents-'));
  process.env.MATIMO_FILE_ROOTS = dir;
  const matimo = await MatimoInstance.init({ autoDiscover: true, onApproval: async () => true });
  const run = async (tool: string, params: Record<string, unknown>) => {
    const result = (await matimo.execute(tool, params)) as Record<string, any>;
    // A failed call comes back as a result with success false.
    if (result.success === false) throw new Error(`${tool}: ${result.error}`);
    return result;
  };

  try {
    const picture = path.join(dir, 'sales.png');
    const chart = await run('chart_create', {
      filePath: picture,
      chartType: 'bar',
      labels: ['Pen', 'Ink', 'Pad'],
      series: [[12, 3, 7]],
      title: 'Units sold',
    });
    console.info(`chart_create: ${chart.bytes} bytes`);

    // The image path is relative: it is also looked for beside the document.
    const report = path.join(dir, 'report.docx');
    const markdown =
      '# Sales\n\nDue **next week**.\n\n![Units sold](sales.png)\n\n| Item | Qty |\n| --- | --- |\n| Pen | 12 |';
    const created = await run('document_create', { filePath: report, markdown });
    console.info(`document_create: ${created.format}, ${created.images} image`);

    const replaced = await run('document_replace_text', {
      filePath: report,
      oldText: 'next week',
      newText: 'on Friday',
    });
    console.info(`document_replace_text: ${replaced.replacements} replacement`);

    const pdf = await run('document_create', { filePath: path.join(dir, 'report.pdf'), markdown });
    console.info(`document_create: ${pdf.format}, ${pdf.bytes} bytes`);

    const deck = path.join(dir, 'review.pptx');
    const made = await run('presentation_create', {
      filePath: deck,
      slides: [
        { title: 'Q3 review', subtitle: 'Sales team' },
        { title: 'Highlights', bullets: ['Pens sold best', '  12 units'], image: 'sales.png' },
        {
          title: 'Numbers',
          table: [
            ['Item', 'Qty'],
            ['Pen', 12],
          ],
          notes: 'Pause here.',
        },
      ],
    });
    console.info(`presentation_create: ${made.slideCount} slides`);

    const read = await run('presentation_extract', { filePath: deck });
    console.info(`presentation_extract: ${JSON.stringify(read.slides[1])}`);
  } finally {
    await matimo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
