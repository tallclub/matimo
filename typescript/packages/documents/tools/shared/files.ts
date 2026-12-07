/**
 * Paths, limits and safe saving, shared by the document tools.
 * Mirrors: python/packages/documents/src/matimo_documents/_files.py
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import JSZip from 'jszip';
import { MatimoError, ErrorCode, resolveToolPath } from '@matimo/core/runtime';

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_UNZIPPED_BYTES = 100 * 1024 * 1024;

export function invalid(message: string, details: Record<string, unknown>): MatimoError {
  return new MatimoError(message, ErrorCode.INVALID_PARAMETER, details);
}

export function resolvePath(value: unknown, name: string, extensions: string[]): string {
  if (typeof value !== 'string' || !value) {
    throw invalid('Missing required parameter', { reason: `${name} is required` });
  }
  if (!extensions.includes(path.extname(value).toLowerCase())) {
    throw invalid('Unsupported file type', { [name]: value, supported: extensions });
  }
  return resolveToolPath(value);
}

export function checkNotExisting(resolved: string, overwrite: boolean): void {
  if (!overwrite && fs.existsSync(resolved)) {
    throw invalid('File already exists', {
      filePath: resolved,
      reason: 'set overwrite to replace it',
    });
  }
}

/** Write beside the target and rename, so a failed save does not leave a broken file. */
export function saveFile(resolved: string, data: Buffer): void {
  const temporary = `${resolved}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(temporary, data, { flag: 'wx' });
    fs.renameSync(temporary, resolved);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // On Linux this fails when a parent is a file. Report the save error, not this one.
    }
    throw new MatimoError('Could not save the file', ErrorCode.EXECUTION_FAILED, {
      filePath: resolved,
      reason: `${(error as Error).message}. Close the file if another program has it open.`,
    });
  }
}

/** Total size of the files inside a zip archive, read from its central directory. */
function unzippedSize(data: Buffer): number | null {
  const end = data.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > data.length) return null;
  const entries = data.readUInt16LE(end + 10);
  let offset = data.readUInt32LE(end + 16);
  let total = 0;
  for (let i = 0; i < entries; i++) {
    if (offset + 46 > data.length || data.readUInt32LE(offset) !== 0x02014b50) return null;
    total += data.readUInt32LE(offset + 24);
    offset +=
      46 +
      data.readUInt16LE(offset + 28) +
      data.readUInt16LE(offset + 30) +
      data.readUInt16LE(offset + 32);
  }
  return total;
}

/** Open a DOCX or PPTX, which are zip archives, after checking its size. */
export async function openArchive(
  resolved: string,
  kind: string,
  mainPart: string
): Promise<JSZip> {
  const stats = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stats?.isFile()) {
    throw new MatimoError('File not found', ErrorCode.FILE_NOT_FOUND, { filePath: resolved });
  }
  if (stats.size > MAX_FILE_BYTES) {
    throw invalid('File too large', { bytes: stats.size, maxBytes: MAX_FILE_BYTES });
  }
  const data = fs.readFileSync(resolved);
  const bad = invalid(`Not a ${kind} file`, { filePath: resolved });
  const size = unzippedSize(data);
  if (size === null) throw bad;
  if (size > MAX_UNZIPPED_BYTES) {
    throw invalid('File too large', { unzippedBytes: size, maxBytes: MAX_UNZIPPED_BYTES });
  }
  const archive = await JSZip.loadAsync(data).catch(() => {
    throw bad;
  });
  if (!archive.file(mainPart)) throw bad;
  return archive;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (whole, name: string) => {
    if (name[0] !== '#') return ENTITIES[name];
    const code = name[1] === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

export function encodeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** True when the text holds a character that XML 1.0 cannot carry. */
export function hasControlCharacters(text: string): boolean {
  return /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(text);
}
