/**
 * Build a .pptx from slides. Text sizes are chosen so that content stays on the slide; what does
 * not fit at the smallest size is refused.
 * Mirrors: python/packages/documents/src/matimo_documents/_pptx.py
 */

import JSZip from 'jszip';
import { encodeXml } from './files.js';
import { fit, type Picture } from './images.js';
import { NOTES_PARTS, PARTS } from './pptx-parts.js';

export interface Slide {
  title: string;
  subtitle: string;
  bullets: { text: string; level: number }[];
  table: string[][];
  picture?: Picture;
  imageName: string;
  notes: string;
}

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
const TYPE = 'application/vnd.openxmlformats-officedocument.';

// A 16:9 slide in EMU, 12700 to the point.
const POINT = 12700;
const SLIDE_WIDTH = 12192000;
const SLIDE_HEIGHT = 6858000;
const LEFT = 838200;
const TOP = 1554480;
const WIDTH = 10515600;
const HEIGHT = 4754880;
const HALF = 5105400;
const BULLET_SIZES = [28, 24, 20, 18, 16, 14];
const TABLE_SIZES = [20, 18, 16, 14, 12];
// The sizes aimed for when a slide has to be split.
const SPLIT_BULLET_SIZE = 18;
const SPLIT_TABLE_SIZE = 14;

/** East Asian characters take about twice the room of Latin ones. */
function units(text: string): number {
  let total = 0;
  for (const ch of text) total += (ch.codePointAt(0) as number) >= 0x2e80 ? 2 : 1;
  return total;
}

function lines(text: string, widthPoints: number, size: number): number {
  const perLine = Math.max(1, Math.floor(widthPoints / (size * 0.52)));
  return Math.max(1, Math.ceil(units(text) / perLine));
}

function bulletsFit(bullets: Slide['bullets'], widthEmu: number, size: number): boolean {
  let height = 0;
  for (const bullet of bullets) {
    const width = widthEmu / POINT - 30 - bullet.level * 36;
    height += lines(bullet.text, width, size) * size * 1.2 + size * 0.3;
  }
  return height <= HEIGHT / POINT - 10;
}

function bulletSize(slide: Slide, widthEmu: number): number | null {
  return BULLET_SIZES.find((size) => bulletsFit(slide.bullets, widthEmu, size)) ?? null;
}

function rowHeights(table: string[][], size: number): number[] {
  const width = WIDTH / POINT / table[0].length - 14;
  return table.map(
    (row) => Math.max(...row.map((cell) => lines(cell, width, size))) * size * 1.2 + 8
  );
}

function tableFits(heights: number[]): boolean {
  return heights.reduce((a, b) => a + b, 0) <= HEIGHT / POINT;
}

function tableLayout(table: string[][]): { size: number; heights: number[] } | null {
  for (const size of TABLE_SIZES) {
    const heights = rowHeights(table, size);
    if (tableFits(heights)) return { size, heights };
  }
  return null;
}

/** Consecutive items in groups that fit; an item too large for any group is left on its own. */
function groups<T>(items: T[], fits: (group: T[]) => boolean): T[][] {
  const out: T[][] = [[]];
  for (const item of items) {
    const last = out[out.length - 1];
    if (last.length && !fits([...last, item])) out.push([item]);
    else last.push(item);
  }
  return out;
}

/** One slide, or several when its bullets or table rows do not fit even at the smallest size. */
export function paginate(slide: Slide): Slide[] {
  const next = (i: number): Slide => ({
    ...slide,
    ...(i > 0 && {
      title: `${slide.title} (continued)`,
      picture: undefined,
      imageName: '',
      notes: '',
    }),
  });
  const width = slide.picture ? HALF : WIDTH;
  if (slide.bullets.length && bulletSize(slide, width) === null) {
    return groups(slide.bullets, (group) => bulletsFit(group, width, SPLIT_BULLET_SIZE)).map(
      (bullets, i) => ({ ...next(i), bullets })
    );
  }
  if (slide.table.length > 2 && !tableLayout(slide.table)) {
    const [head, ...rows] = slide.table;
    return groups(rows, (group) => tableFits(rowHeights([head, ...group], SPLIT_TABLE_SIZE))).map(
      (group, i) => ({ ...next(i), table: [head, ...group] })
    );
  }
  return [slide];
}

/** Markdown bold is common in what models write; show it as bold, not as asterisks. */
function runs(text: string, size: number, bold = false): string {
  return text
    .split(/\*\*(.+?)\*\*/)
    .map((part, i) =>
      part
        ? `<a:r><a:rPr lang="en-US" sz="${size * 100}"${bold || i % 2 ? ' b="1"' : ''}/><a:t>${encodeXml(part)}</a:t></a:r>`
        : ''
    )
    .join('');
}

function box(x: number, y: number, cx: number, cy: number): string {
  return `<a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/>`;
}

function shape(
  id: number,
  name: string,
  placeholder: string,
  position: string,
  body: string,
  anchor = 't'
): string {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph ${placeholder}/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm>${position}</a:xfrm></p:spPr><p:txBody><a:bodyPr wrap="square" anchor="${anchor}"><a:normAutofit/></a:bodyPr><a:lstStyle/>${body}</p:txBody></p:sp>`;
}

function tableFrame(slide: Slide): string {
  const { size, heights } = tableLayout(slide.table) as { size: number; heights: number[] };
  const columns = slide.table[0].length;
  const each = Math.floor(WIDTH / columns);
  const line = (tag: string) =>
    `<a:${tag} w="9525"><a:solidFill><a:srgbClr val="D1D5DB"/></a:solidFill></a:${tag}>`;
  const borders = ['lnL', 'lnR', 'lnT', 'lnB'].map(line).join('');
  const rows = slide.table
    .map((row, r) => {
      const cells = row
        .map((cell) => {
          const fill = r === 0 ? 'F3F4F6' : 'FFFFFF';
          return `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p>${runs(cell, size, r === 0)}<a:endParaRPr lang="en-US" sz="${size * 100}"/></a:p></a:txBody><a:tcPr>${borders}<a:solidFill><a:srgbClr val="${fill}"/></a:solidFill></a:tcPr></a:tc>`;
        })
        .join('');
      return `<a:tr h="${Math.round(heights[r] * POINT)}">${cells}</a:tr>`;
    })
    .join('');
  const total = Math.round(heights.reduce((a, b) => a + b, 0) * POINT);
  return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="3" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm>${box(LEFT, TOP, each * columns, total)}</p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1"/><a:tblGrid>${`<a:gridCol w="${each}"/>`.repeat(columns)}</a:tblGrid>${rows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
}

function pictureShape(slide: Slide): string {
  const picture = slide.picture as Picture;
  const left = slide.bullets.length ? LEFT + WIDTH - HALF : LEFT;
  const room = slide.bullets.length ? HALF : WIDTH;
  // Pixels at 96 to the inch are 9525 EMU. A picture may be enlarged to twice its size.
  const natural = { ...picture, width: picture.width * 19050, height: picture.height * 19050 };
  const { width, height } = fit(natural, room, HEIGHT);
  const cx = Math.round(width);
  const cy = Math.round(height);
  const position = box(
    left + Math.floor((room - cx) / 2),
    TOP + Math.floor((HEIGHT - cy) / 2),
    cx,
    cy
  );
  return `<p:pic><p:nvPicPr><p:cNvPr id="4" name="Picture" descr="${encodeXml(slide.imageName)}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm>${position}</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
}

function isTitleSlide(slide: Slide): boolean {
  return !slide.bullets.length && !slide.table.length && !slide.picture;
}

function slideXml(slide: Slide, number: number): string {
  const shapes: string[] = [];
  const long = units(slide.title) > 54;
  if (isTitleSlide(slide)) {
    const title = `<a:p><a:pPr algn="ctr"/>${runs(slide.title, long ? 32 : 40, true)}</a:p>`;
    shapes.push(
      shape(2, 'Title', 'type="ctrTitle"', box(LEFT, 1828800, WIDTH, 1828800), title, 'b')
    );
    if (slide.subtitle) {
      const text = `<a:p><a:pPr marL="0" indent="0" algn="ctr"><a:buNone/></a:pPr>${runs(slide.subtitle, 22)}</a:p>`;
      shapes.push(
        shape(3, 'Subtitle', 'type="subTitle" idx="1"', box(LEFT, 3840480, WIDTH, 1280160), text)
      );
    }
  } else {
    const title = `<a:p>${runs(slide.title, long ? 24 : 32, true)}</a:p>`;
    shapes.push(shape(2, 'Title', 'type="title"', box(LEFT, 365760, WIDTH, 1005840), title, 'b'));
    if (slide.bullets.length) {
      const width = slide.picture ? HALF : WIDTH;
      const size = bulletSize(slide, width) as number;
      const text = slide.bullets
        .map(
          (b) =>
            `<a:p><a:pPr lvl="${b.level}"/>${runs(b.text, b.level ? Math.max(12, size - 4) : size)}</a:p>`
        )
        .join('');
      shapes.push(shape(3, 'Content', 'type="body" idx="1"', box(LEFT, TOP, width, HEIGHT), text));
    }
    if (slide.table.length) shapes.push(tableFrame(slide));
    if (slide.picture) shapes.push(pictureShape(slide));
  }
  return `${HEAD}<p:sld ${NS}><p:cSld name="Slide ${number}"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shapes.join('')}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
}

function notesXml(notes: string): string {
  const text = notes
    .split('\n')
    .map((line) => `<a:p>${runs(line, 12)}</a:p>`)
    .join('');
  return `${HEAD}<p:notes ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image"/><p:cNvSpPr/><p:nvPr><p:ph type="sldImg" idx="2"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" sz="quarter" idx="3"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${text}</p:txBody></p:sp></p:spTree></p:cSld></p:notes>`;
}

function relations(items: [string, string][]): string {
  const body = items
    .map(
      ([kind, target], i) =>
        `<Relationship Id="rId${i + 1}" Type="${REL}${kind}" Target="${target}"/>`
    )
    .join('');
  return `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${body}</Relationships>`;
}

/** Why a slide cannot be laid out, or null. */
export function overflow(slide: Slide): string | null {
  if (units(slide.title) > 130) return 'its title is too long; shorten it';
  if (slide.bullets.length && bulletSize(slide, slide.picture ? HALF : WIDTH) === null) {
    return 'one of its bullets is too long to fit on a slide; shorten it';
  }
  if (slide.table.length && !tableLayout(slide.table)) {
    return 'one of its table rows is too tall to fit on a slide; shorten the text or use fewer columns';
  }
  return null;
}

export async function renderPptx(slides: Slide[]): Promise<Buffer> {
  const parts: Record<string, string | Buffer> = { ...PARTS };
  const hasNotes = slides.some((slide) => slide.notes);
  const overrides: [string, string][] = [
    ['ppt/presentation.xml', 'presentationml.presentation.main+xml'],
    ['ppt/theme/theme1.xml', 'theme+xml'],
    ['ppt/slideMasters/slideMaster1.xml', 'presentationml.slideMaster+xml'],
    ['ppt/slideLayouts/slideLayout1.xml', 'presentationml.slideLayout+xml'],
    ['ppt/slideLayouts/slideLayout2.xml', 'presentationml.slideLayout+xml'],
  ];
  const links: [string, string][] = [
    ['slideMaster', 'slideMasters/slideMaster1.xml'],
    ['theme', 'theme/theme1.xml'],
  ];
  if (hasNotes) {
    Object.assign(parts, NOTES_PARTS);
    links.push(['notesMaster', 'notesMasters/notesMaster1.xml']);
    overrides.push(
      ['ppt/theme/theme2.xml', 'theme+xml'],
      ['ppt/notesMasters/notesMaster1.xml', 'presentationml.notesMaster+xml']
    );
  }

  const ids: string[] = [];
  let notesCount = 0;
  let pictures = 0;
  slides.forEach((slide, i) => {
    const number = i + 1;
    const own: [string, string][] = [
      ['slideLayout', `../slideLayouts/slideLayout${isTitleSlide(slide) ? 1 : 2}.xml`],
    ];
    if (slide.picture) {
      pictures += 1;
      const name = `image${pictures}.${slide.picture.type === 'png' ? 'png' : 'jpeg'}`;
      parts[`ppt/media/${name}`] = slide.picture.data;
      own.push(['image', `../media/${name}`]);
    }
    if (slide.notes) {
      notesCount += 1;
      const part = `ppt/notesSlides/notesSlide${notesCount}.xml`;
      own.push(['notesSlide', `../notesSlides/notesSlide${notesCount}.xml`]);
      parts[part] = notesXml(slide.notes);
      parts[`ppt/notesSlides/_rels/notesSlide${notesCount}.xml.rels`] = relations([
        ['notesMaster', '../notesMasters/notesMaster1.xml'],
        ['slide', `../slides/slide${number}.xml`],
      ]);
      overrides.push([part, 'presentationml.notesSlide+xml']);
    }
    parts[`ppt/slides/slide${number}.xml`] = slideXml(slide, number);
    parts[`ppt/slides/_rels/slide${number}.xml.rels`] = relations(own);
    overrides.push([`ppt/slides/slide${number}.xml`, 'presentationml.slide+xml']);
    links.push(['slide', `slides/slide${number}.xml`]);
    ids.push(`<p:sldId id="${256 + i}" r:id="rId${links.length}"/>`);
  });

  const notesList = hasNotes
    ? '<p:notesMasterIdLst><p:notesMasterId r:id="rId3"/></p:notesMasterIdLst>'
    : '';
  parts['ppt/presentation.xml'] =
    `${HEAD}<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>${notesList}<p:sldIdLst>${ids.join('')}</p:sldIdLst><p:sldSz cx="${SLIDE_WIDTH}" cy="${SLIDE_HEIGHT}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`;
  parts['ppt/_rels/presentation.xml.rels'] = relations(links);
  const defaults = [
    ['rels', 'application/vnd.openxmlformats-package.relationships+xml'],
    ['xml', 'application/xml'],
    ['png', 'image/png'],
    ['jpeg', 'image/jpeg'],
  ]
    .map(([extension, type]) => `<Default Extension="${extension}" ContentType="${type}"/>`)
    .join('');
  parts['[Content_Types].xml'] =
    `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${defaults}${overrides
      .map(([name, type]) => `<Override PartName="/${name}" ContentType="${TYPE}${type}"/>`)
      .join('')}</Types>`;

  const zip = new JSZip();
  // PowerPoint expects the content types first.
  const names = Object.keys(parts).sort((a, b) =>
    a === '[Content_Types].xml' ? -1 : b === '[Content_Types].xml' ? 1 : 0
  );
  for (const name of names) zip.file(name, parts[name], { createFolders: false });
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
