/**
 * Local PNG and JPEG files placed in documents and slides. Nothing is fetched from the network.
 * Mirrors: python/packages/documents/src/matimo_documents/_images.py
 */

import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { ErrorCode, resolveToolPath } from '@matimo/core/runtime';
import { fail, invalid, MAX_FILE_BYTES } from './files.js';

export const MAX_IMAGES = 50;
const MAX_PIXELS = 40_000_000;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface Picture {
  data: Buffer;
  type: 'png' | 'jpg';
  width: number;
  height: number;
}

/** A scheme of two letters or more, so that a Windows drive letter is not taken for one. */
export function isRemote(source: string): boolean {
  return /^[a-z][a-z0-9+.-]+:/i.test(source);
}

// Samples per pixel and the bit depths allowed, for each PNG colour type.
const PNG_TYPES: Record<number, [number, number[]]> = {
  0: [1, [1, 2, 4, 8, 16]],
  2: [3, [8, 16]],
  3: [1, [1, 2, 4, 8]],
  4: [2, [8, 16]],
  6: [4, [8, 16]],
};

/**
 * pdfkit unpacks PNG data later, where an error cannot be caught and ends the process.
 * So the whole picture is checked here first.
 */
function pngSize(data: Buffer): Omit<Picture, 'data'> | null {
  if (data.length < 33 || data.toString('latin1', 12, 16) !== 'IHDR') return null;
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  const [depth, colour, , , interlace] = data.subarray(24, 29);
  const kind = PNG_TYPES[colour];
  if (!width || !height || !kind || !kind[1].includes(depth) || interlace !== 0) return null;
  // Too large is reported by the caller, without unpacking it.
  if (width * height > MAX_PIXELS) return { type: 'png', width, height };

  const parts: Buffer[] = [];
  let palette = false;
  let ended = false;
  for (let at = 8; at + 12 <= data.length && !ended;) {
    const length = data.readUInt32BE(at);
    if (at + 12 + length > data.length) return null;
    const name = data.toString('latin1', at + 4, at + 8);
    if (name === 'IDAT') parts.push(data.subarray(at + 8, at + 8 + length));
    palette ||= name === 'PLTE';
    ended = name === 'IEND';
    at += 12 + length;
  }
  if (!ended || (colour === 3 && !palette)) return null;
  const row = Math.ceil((width * kind[0] * depth) / 8) + 1;
  try {
    const pixels = zlib.inflateSync(Buffer.concat(parts), { maxOutputLength: row * height });
    if (pixels.length !== row * height) return null;
    for (let at = 0; at < pixels.length; at += row) {
      if (pixels[at] > 4) return null;
    }
  } catch {
    return null;
  }
  return { type: 'png', width, height };
}

function size(data: Buffer): Omit<Picture, 'data'> | null {
  if (data.subarray(0, 8).equals(PNG)) return pngSize(data);
  // A cut-off JPEG has no end marker.
  if (data[0] !== 0xff || data[1] !== 0xd8 || data.lastIndexOf(Buffer.from([0xff, 0xd9])) < 0) {
    return null;
  }
  let at = 2;
  while (at + 9 < data.length && data[at] === 0xff) {
    const marker = data[at + 1];
    // The start-of-frame markers carry the size; C4, C8 and CC are other things.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { type: 'jpg', width: data.readUInt16BE(at + 7), height: data.readUInt16BE(at + 5) };
    }
    at += 2 + data.readUInt16BE(at + 2);
  }
  return null;
}

/**
 * A relative path is looked up from the working folder, then beside the output. The working folder
 * is often outside MATIMO_FILE_ROOTS, so a refusal there must not stop the second look.
 */
function locate(source: string, beside: string): string {
  if (path.isAbsolute(source)) return resolveToolPath(source);
  try {
    const here = resolveToolPath(source);
    if (fs.existsSync(here)) return here;
  } catch {
    // Not allowed from the working folder; the path beside the output is checked next.
  }
  return resolveToolPath(path.join(beside, source));
}

/** Read an image from a local path. */
export function loadImage(source: string, beside: string): Picture {
  if (isRemote(source)) {
    throw invalid('Unsupported image', {
      image: source,
      reason: `"${source}" is not a local file. Images are not fetched from the network; give the path of a PNG or JPEG file.`,
    });
  }
  const resolved = locate(source, beside);
  const stats = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stats?.isFile()) {
    throw fail('Image not found', ErrorCode.FILE_NOT_FOUND, {
      image: resolved,
      reason: `There is no file at ${resolved}. Create it first (chart_create writes .png files) and wait for that call to finish, or fix the path.`,
    });
  }
  if (stats.size > MAX_FILE_BYTES) {
    throw invalid('Image too large', {
      image: resolved,
      reason: `${resolved} takes ${stats.size} bytes and the limit is ${MAX_FILE_BYTES}.`,
    });
  }
  const data = fs.readFileSync(resolved);
  const found = size(data);
  if (!found || !found.width || !found.height) {
    throw invalid('Unsupported image', {
      image: resolved,
      reason: `${resolved} is not a readable PNG or JPEG file. For a chart, call chart_create with a path ending in .png.`,
    });
  }
  if (found.width * found.height > MAX_PIXELS) {
    throw invalid('Image too large', {
      image: resolved,
      reason: `${resolved} is ${found.width} by ${found.height} pixels. Use a smaller picture.`,
    });
  }
  return { data, ...found };
}

/** The largest size within the box that keeps the shape; small pictures are not enlarged. */
export function fit(picture: Picture, maxWidth: number, maxHeight: number) {
  const scale = Math.min(1, maxWidth / picture.width, maxHeight / picture.height);
  return { width: picture.width * scale, height: picture.height * scale };
}
