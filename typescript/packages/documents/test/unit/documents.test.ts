/**
 * Document tools. Keep in step with python/packages/documents/tests/unit/test_documents.py.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import yaml from 'js-yaml';
import JSZip from 'jszip';
import { ErrorCode } from '../../../core/src/errors/matimo-error';
import create from '../../tools/document_create/index';
import replaceText from '../../tools/document_replace_text/index';
import extract from '../../tools/presentation_extract/index';
import chart from '../../tools/chart_create/index';
import { fmt } from '../../tools/shared/chart';
import { parseMarkdown } from '../../tools/shared/markdown';

const INVALID = expect.objectContaining({ code: ErrorCode.INVALID_PARAMETER });
const invalidWith = (start: string) =>
  expect.objectContaining({ message: expect.stringContaining(start) });

const MARKDOWN = `# Report & "plan"

Some **bold**, *italic*, \`a < b\` and a [site](https://example.com).

- one
  1. nested
- two

1. first

| Name | Qty |
| --- | --- |
| Pen | 12 |

> quoted

\`\`\`
code line
\`\`\`

---

![a picture](x.png)
`;

describe('document tools', () => {
  let dir: string;
  const at = (name: string) => path.join(dir, name);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo docs '));
  });

  afterEach(() => {
    delete process.env.MATIMO_FILE_ROOTS;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const partOf = async (file: string, name = 'word/document.xml') =>
    (await JSZip.loadAsync(fs.readFileSync(file))).file(name)!.async('string');

  const textOf = async (file: string) =>
    [...(await partOf(file)).matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]).join('');

  const writeZip = async (file: string, parts: Record<string, string>) => {
    const zip = new JSZip();
    for (const [name, xml] of Object.entries(parts)) zip.file(name, xml);
    fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
  };

  const word = (file: string, body: string, extra: Record<string, string> = {}) =>
    writeZip(file, {
      'word/document.xml': `<w:document><w:body>${body}</w:body></w:document>`,
      ...extra,
    });
  const run = (text: string) => `<w:r><w:t>${text}</w:t></w:r>`;

  describe('definitions', () => {
    it.each(['document_create', 'document_replace_text', 'presentation_extract', 'chart_create'])(
      '%s asks for approval and matches its directory',
      (name) => {
        const definition = yaml.load(
          fs.readFileSync(path.join(__dirname, '../../tools', name, 'definition.yaml'), 'utf8')
        ) as Record<string, unknown>;
        expect(definition.name).toBe(name);
        expect(definition.requires_approval).toBe(true);
      }
    );
  });

  describe('document_create', () => {
    it('parses the Markdown it supports', () => {
      expect(parseMarkdown(MARKDOWN).map((b) => b.type)).toEqual([
        'heading',
        'paragraph',
        'item',
        'item',
        'item',
        'item',
        'table',
        'quote',
        'code',
        'rule',
        'paragraph',
      ]);
    });

    it('creates a Word document in a new folder', async () => {
      const file = at('new folder/report.docx');
      const result = await create({ filePath: file, markdown: MARKDOWN, title: 'My title' });
      expect(result).toMatchObject({ success: true, format: 'docx', filePath: file });
      const text = await textOf(file);
      for (const wanted of [
        'My title',
        'Report &amp; ',
        'a &lt; b',
        'nested',
        'Pen',
        'code line',
        'a picture',
      ]) {
        expect(text).toContain(wanted);
      }
      expect(text).toContain('site (https://example.com)');
    });

    it('creates a PDF', async () => {
      const result = await create({
        filePath: at('report.pdf'),
        markdown: MARKDOWN,
        title: 'Café',
      });
      expect(result.format).toBe('pdf');
      expect(fs.readFileSync(at('report.pdf')).subarray(0, 5).toString()).toBe('%PDF-');
    });

    it('takes any language in Word but only Latin text in PDF', async () => {
      await create({ filePath: at('hi.docx'), markdown: 'नमस्ते' });
      expect(await textOf(at('hi.docx'))).toBe('नमस्ते');
      await expect(create({ filePath: at('hi.pdf'), markdown: 'नमस्ते' })).rejects.toEqual(
        invalidWith('Character not supported in PDF')
      );
      expect(fs.existsSync(at('hi.pdf'))).toBe(false);
    });

    it('replaces a file only when asked', async () => {
      await create({ filePath: at('a.docx'), markdown: 'first' });
      await expect(create({ filePath: at('a.docx'), markdown: 'second' })).rejects.toEqual(
        invalidWith('File already exists')
      );
      await create({ filePath: at('a.docx'), markdown: 'second', overwrite: true });
      expect(await textOf(at('a.docx'))).toBe('second');
      expect(fs.readdirSync(dir)).toEqual(['a.docx']);
    });

    it.each([
      [{ filePath: 'a.txt', markdown: 'x' }],
      [{ filePath: '', markdown: 'x' }],
      [{ filePath: 'a.docx', markdown: '  ' }],
      [{ filePath: 'a.docx', markdown: 'x'.repeat(500_001) }],
      [{ filePath: 'a.docx', markdown: 'a\u0000b' }],
    ])('rejects bad input %#', async (params) => {
      await expect(create(params)).rejects.toEqual(INVALID);
    });

    it('reports a file that cannot be saved', async () => {
      fs.writeFileSync(at('blocked'), '');
      await expect(create({ filePath: at('blocked/a.docx'), markdown: 'x' })).rejects.toEqual(
        expect.objectContaining({ code: ErrorCode.EXECUTION_FAILED })
      );
    });

    it('stays inside MATIMO_FILE_ROOTS', async () => {
      fs.mkdirSync(at('allowed'));
      process.env.MATIMO_FILE_ROOTS = at('allowed');
      await expect(create({ filePath: at('out.docx'), markdown: 'x' })).rejects.toThrow();
      expect(fs.existsSync(at('out.docx'))).toBe(false);
    });
  });

  describe('document_replace_text', () => {
    it('replaces text split across runs and keeps the other runs', async () => {
      const file = at('a.docx');
      await word(
        file,
        `<w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr>${run('Hello wor')}` +
          `<w:r><w:rPr><w:b/></w:rPr><w:t>ld and</w:t></w:r>${run(' more')}</w:p>`
      );
      const result = await replaceText({
        filePath: file,
        oldText: 'world and',
        newText: 'R & <D>',
      });
      expect(result).toMatchObject({ success: true, replacements: 1, filePath: file });
      const xml = await partOf(file);
      expect(xml).toContain('<w:t xml:space="preserve">Hello R &amp; &lt;D&gt;</w:t>');
      expect(xml).toContain('<w:rPr><w:b/></w:rPr><w:t xml:space="preserve"></w:t>');
      expect(xml).toContain('<w:t> more</w:t>');
    });

    it('needs replaceAll for several matches, and changes headers too', async () => {
      const file = at('a.docx');
      await word(file, `<w:p>${run('cat cat')}</w:p>`, {
        'word/header1.xml': `<w:hdr><w:p>${run('cat')}</w:p></w:hdr>`,
      });
      await expect(replaceText({ filePath: file, oldText: 'cat', newText: 'dog' })).rejects.toEqual(
        invalidWith('Text occurs more than once')
      );
      const result = await replaceText({
        filePath: file,
        oldText: 'cat',
        newText: 'dog',
        replaceAll: true,
        outputPath: at('b.docx'),
      });
      expect(result).toMatchObject({ replacements: 3, filePath: at('b.docx') });
      expect(await textOf(at('b.docx'))).toBe('dog dog');
      expect(await partOf(at('b.docx'), 'word/header1.xml')).toContain('>dog<');
      expect(await textOf(file)).toBe('cat cat');
    });

    it('does not match across paragraphs, tabs or breaks', async () => {
      const file = at('a.docx');
      await word(
        file,
        `<w:p>${run('one')}</w:p><w:p/><w:p>${run('two')}<w:r><w:tab/></w:r>${run('three')}</w:p>`
      );
      for (const oldText of ['onetwo', 'twothree', 'absent']) {
        await expect(replaceText({ filePath: file, oldText, newText: 'x' })).rejects.toEqual(
          invalidWith('Text not found')
        );
      }
    });

    it('works on a document made by document_create', async () => {
      const file = at('a.docx');
      await create({ filePath: file, markdown: 'Due **next** week' });
      await replaceText({ filePath: file, oldText: 'next week', newText: 'Friday' });
      expect(await textOf(file)).toBe('Due Friday');
    });

    it.each([
      [{ oldText: '', newText: 'x' }],
      [{ oldText: 'a', newText: undefined as unknown as string }],
      [{ oldText: 'a', newText: 'two\nlines' }],
    ])('rejects bad input %#', async (params) => {
      await expect(replaceText({ filePath: at('a.docx'), ...params })).rejects.toEqual(INVALID);
    });

    it('rejects files that are missing, too large or not Word', async () => {
      const params = { oldText: 'a', newText: 'b' };
      await expect(replaceText({ filePath: at('none.docx'), ...params })).rejects.toEqual(
        expect.objectContaining({ code: ErrorCode.FILE_NOT_FOUND })
      );
      fs.writeFileSync(at('text.docx'), 'not a zip');
      await expect(replaceText({ filePath: at('text.docx'), ...params })).rejects.toEqual(
        invalidWith('Not a .docx file')
      );
      await writeZip(at('other.docx'), { 'a.txt': 'x' });
      await expect(replaceText({ filePath: at('other.docx'), ...params })).rejects.toEqual(
        invalidWith('Not a .docx file')
      );
      fs.writeFileSync(at('big.docx'), Buffer.alloc(10 * 1024 * 1024 + 1));
      await expect(replaceText({ filePath: at('big.docx'), ...params })).rejects.toEqual(
        invalidWith('File too large')
      );
    });

    it('rejects a small file that unpacks to a very large one', async () => {
      const zip = new JSZip();
      zip.file('word/document.xml', Buffer.alloc(101 * 1024 * 1024));
      fs.writeFileSync(
        at('bomb.docx'),
        await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
      );
      await expect(
        replaceText({ filePath: at('bomb.docx'), oldText: 'a', newText: 'b' })
      ).rejects.toEqual(invalidWith('File too large'));
    }, 30_000);
  });

  describe('presentation_extract', () => {
    const slide = (text: string) =>
      `<p:sld><p:sp><a:p><a:r><a:t>${text}</a:t></a:r><a:br/><a:r><a:t>R &amp; D</a:t></a:r></a:p><a:p></a:p></p:sp></p:sld>`;
    const rels = (items: [string, string, string][]) =>
      `<Relationships>${items
        .map(
          ([id, type, target]) =>
            `<Relationship Id="${id}" Type="http://x/${type}" Target="${target}"/>`
        )
        .join('')}</Relationships>`;
    const deck = (file: string, first: string) =>
      writeZip(file, {
        'ppt/presentation.xml':
          '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/><p:sldId id="258" r:id="gone"/></p:sldIdLst></p:presentation>',
        'ppt/_rels/presentation.xml.rels': rels([
          ['rId1', 'slide', 'slides/slide1.xml'],
          ['rId2', 'slide', '/ppt/slides/slide2.xml'],
        ]),
        'ppt/slides/slide1.xml': slide('shown second'),
        'ppt/slides/slide2.xml': slide(first),
        'ppt/slides/_rels/slide2.xml.rels': rels([
          ['rId1', 'notesSlide', '../notesSlides/notesSlide1.xml'],
        ]),
        'ppt/notesSlides/notesSlide1.xml':
          '<p:notes><p:sp><p:ph type="sldNum"/><a:p><a:t>1</a:t></a:p></p:sp><p:sp><p:ph type="body" idx="1"/><a:p><a:t>say this</a:t></a:p></p:sp></p:notes>',
      });

    it('returns slides in presentation order with their notes', async () => {
      await deck(at('a.pptx'), 'shown first');
      expect(await extract({ filePath: at('a.pptx') })).toMatchObject({
        success: true,
        slideCount: 3,
        truncated: false,
        slides: [
          { number: 1, text: ['shown first\nR & D'], notes: 'say this' },
          { number: 2, text: ['shown second\nR & D'], notes: '' },
        ],
      });
    });

    it('stops at the character limit', async () => {
      await deck(at('a.pptx'), 'x'.repeat(200_001));
      expect(await extract({ filePath: at('a.pptx') })).toMatchObject({
        slides: [],
        truncated: true,
      });
    });

    it('rejects a file that is not a presentation', async () => {
      await word(at('a.pptx'), '');
      await expect(extract({ filePath: at('a.pptx') })).rejects.toEqual(
        invalidWith('Not a .pptx file')
      );
    });
  });

  describe('chart_create', () => {
    const base = { chartType: 'bar', labels: ['a', 'b'], series: [[1, -2]] };
    const draw = async (extra: Record<string, unknown>) => {
      const file = at('c.svg');
      await chart({ ...base, filePath: file, overwrite: true, ...extra });
      return fs.readFileSync(file, 'utf8');
    };

    it('formats numbers the way the Python tool does', () => {
      expect([fmt(1.005), fmt(-0.001), fmt(2.5), fmt(-3.456), fmt(100)]).toEqual([
        '1',
        '0',
        '2.5',
        '-3.46',
        '100',
      ]);
    });

    it('draws bars with a title, axis names and a legend, escaping text', async () => {
      const svg = await draw({
        series: [
          [1, -2],
          [3, 4],
        ],
        seriesNames: ['x & y', 'z'],
        title: '<T>',
        xLabel: 'month',
        yLabel: 'total',
      });
      expect(svg.match(/<rect /g)).toHaveLength(7);
      expect(svg).toContain('&lt;T&gt;');
      expect(svg).toContain('x &amp; y');
      expect(svg).toContain('rotate(-90');
      expect(svg.endsWith('</svg>\n')).toBe(true);
    });

    it('draws lines, showing only some of many labels', async () => {
      const labels = Array.from({ length: 30 }, (_, i) => `L${i}`);
      const svg = await draw({ chartType: 'line', labels, series: [labels.map(() => 5)] });
      expect(svg).toContain('<polyline');
      expect(svg).toContain('>L3<');
      expect(svg).not.toContain('>L1<');
    });

    it('draws pie charts, including a single full slice', async () => {
      expect(await draw({ chartType: 'pie', series: [[1, 3]] })).toContain('b (75%)');
      expect(await draw({ chartType: 'pie', series: [[5, 0]] })).toContain('<circle cx="280"');
    });

    it('draws scatter charts from numeric labels', async () => {
      const svg = await draw({ chartType: 'scatter', labels: ['0.5', '10'] });
      expect(svg.match(/<circle /g)).toHaveLength(2);
    });

    it.each([
      [{ chartType: 'radar' }],
      [{ labels: [] }],
      [{ labels: [1, 2] }],
      [{ series: [] }],
      [{ series: [[1]] }],
      [{ series: [[1, '2']] }],
      [{ series: [[1, 1e13]] }],
      [{ seriesNames: ['one', 'two'] }],
      [{ title: 'x'.repeat(201) }],
      [{ chartType: 'pie', series: [[1, -1]] }],
      [{ chartType: 'pie', series: [[0, 0]] }],
      [
        {
          chartType: 'pie',
          series: [
            [1, 2],
            [1, 2],
          ],
        },
      ],
      [{ chartType: 'scatter', labels: ['1', 'two'] }],
      [{ filePath: 'c.png' }],
    ])('rejects bad input %#', async (extra) => {
      await expect(chart({ ...base, filePath: at('c.svg'), ...extra } as never)).rejects.toEqual(
        INVALID
      );
    });

    it('keeps an existing file unless overwrite is set', async () => {
      await chart({ ...base, filePath: at('c.svg') });
      await expect(chart({ ...base, filePath: at('c.svg') })).rejects.toEqual(
        invalidWith('File already exists')
      );
    });
  });

  describe('messages an agent can act on', () => {
    const failure = async (call: Promise<unknown>) =>
      (
        await call.then(
          () => new Error('it did not fail'),
          (error: Error) => error
        )
      ).message;
    const target = (name: string) => path.join(folderForMessages, name);
    let folderForMessages: string;

    beforeEach(() => {
      folderForMessages = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo msg '));
    });
    afterEach(() => fs.rmSync(folderForMessages, { recursive: true, force: true }));

    it('shows the text the document does have', async () => {
      const filePath = target('a.docx');
      await create({ filePath, markdown: 'Between Initech and the client\u2019s agent.' });
      const near = await failure(replaceText({ filePath, oldText: 'INITECH', newText: 'x' }));
      expect(near).toContain(
        'Text not found. There is no exact match, but the document has "Initech"'
      );
      expect(await failure(replaceText({ filePath, oldText: "client's", newText: 'x' }))).toContain(
        'has "client\u2019s"'
      );
      expect(await failure(replaceText({ filePath, oldText: 'Globex', newText: 'x' }))).toContain(
        'Read the document with extract_from_file'
      );
      expect(await failure(replaceText({ filePath, oldText: 'a\nb', newText: 'x' }))).toContain(
        'Replace one line at a time'
      );
    });

    it('explains the shape of series', async () => {
      const base = { filePath: target('c.svg'), chartType: 'bar', labels: ['a', 'b', 'c'] };
      expect(await failure(chart({ ...base, series: [[12], [3.5], [7]] }))).toContain(
        'Send [[12, 3.5, 7]].'
      );
      expect(await failure(chart({ ...base, series: [[1, 2]] }))).toContain(
        'Series 1 has 2 numbers for 3 labels.'
      );
      expect(
        await failure(
          chart({
            ...base,
            chartType: 'pie',
            series: [
              [1, 2, 3],
              [1, 2, 3],
            ],
          })
        )
      ).toContain('A pie chart takes one series and there are 2.');
      expect(
        await failure(chart({ ...base, series: [[1, 2, 3]], seriesNames: ['a', 'b'] }))
      ).toContain('there are 1 series and 2 names');
    });

    it('names the extension, the character and the way out', async () => {
      expect(await failure(create({ filePath: target('a.doc'), markdown: 'x' }))).toContain(
        'filePath must end in .docx or .pdf. Save old Office files'
      );
      expect(await failure(create({ filePath: target('a.pdf'), markdown: '\u20b94' }))).toContain(
        '(U+20B9) cannot be shown: PDF output covers Latin characters only. Use a .docx path'
      );
    });

    it('warns that images are left out', async () => {
      const result = await create({ filePath: target('i.docx'), markdown: '![logo](l.png)' });
      expect(result.warnings).toEqual([
        'Images were not embedded; their alt text was written instead.',
      ]);
      expect(await create({ filePath: target('n.docx'), markdown: 'x' })).not.toHaveProperty(
        'warnings'
      );
    });
  });
});
