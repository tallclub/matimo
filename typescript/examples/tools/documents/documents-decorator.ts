/**
 * Document, presentation and chart tools through the @tool decorator. Needs no API key.
 *
 *   pnpm documents:decorator
 *
 * @tool sends arguments in the order the tool definition lists its parameters.
 *
 * Everything happens in a temporary folder. Approval is granted automatically here because the
 * script only touches that folder; in your own code, ask a person.
 */

/* eslint-disable @typescript-eslint/no-unused-vars, @typescript-eslint/no-explicit-any */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MatimoInstance, setGlobalMatimoInstance, tool } from '@matimo/core';

class Reports {
  @tool('document_create')
  async create(filePath: string, markdown: string, title: string): Promise<any> {}

  @tool('document_replace_text')
  async replace(filePath: string, oldText: string, newText: string): Promise<any> {}

  @tool('chart_create')
  async chart(
    filePath: string,
    chartType: string,
    labels: string[],
    series: number[][]
  ): Promise<any> {}

  @tool('presentation_create')
  async deck(filePath: string, slides: Record<string, unknown>[]): Promise<any> {}

  @tool('presentation_extract')
  async slides(filePath: string): Promise<any> {}
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-documents-decorator-'));
  process.env.MATIMO_FILE_ROOTS = dir;
  const matimo = await MatimoInstance.init({ autoDiscover: true, onApproval: async () => true });
  setGlobalMatimoInstance(matimo);
  const reports = new Reports();

  try {
    const filePath = path.join(dir, 'notes.docx');
    const created = await reports.create(filePath, '- Ship the draft\n- Review it', 'Notes');
    console.info(`document_create: ${created.bytes} bytes`);
    const replaced = await reports.replace(filePath, 'draft', 'report');
    console.info(`document_replace_text: ${replaced.replacements} replacement`);
    const chart = await reports.chart(
      path.join(dir, 'split.png'),
      'pie',
      ['Done', 'Open'],
      [[7, 3]]
    );
    console.info(`chart_create: ${chart.bytes} bytes`);
    const deck = await reports.deck(path.join(dir, 'status.pptx'), [
      { title: 'Status', bullets: ['7 done', '3 open'], image: 'split.png' },
    ]);
    console.info(`presentation_create: ${deck.slideCount} slide`);
    const read = await reports.slides(path.join(dir, 'status.pptx'));
    console.info(`presentation_extract: ${JSON.stringify(read.slides[0].text)}`);
  } finally {
    await matimo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
