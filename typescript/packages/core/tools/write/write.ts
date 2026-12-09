/**
 * Write Tool - create a file, or replace one when overwrite is set.
 * Mirrors: python/packages/core/src/matimo/tools/write/write.py
 */

import fs from 'fs';
import path from 'path';
import { MatimoError, ErrorCode, resolveToolPath } from '@matimo/core/runtime';

const MAX_BYTES = 10 * 1024 * 1024;

const ENCODINGS: Record<string, BufferEncoding> = {
  utf8: 'utf8',
  'utf-8': 'utf8',
  utf16: 'utf16le',
  'utf-16': 'utf16le',
  ascii: 'ascii',
  latin1: 'latin1',
};

/** Highest character code each single-byte encoding can hold. */
const MAX_CODE: Partial<Record<BufferEncoding, number>> = { ascii: 0x7f, latin1: 0xff };

interface WriteParams {
  filePath: string;
  content: string;
  overwrite?: boolean;
  encoding?: string;
}

interface WriteResult {
  success: boolean;
  filePath: string;
  bytesWritten: number;
  created: boolean;
  duration: number;
}

function invalid(message: string, details: Record<string, unknown>): MatimoError {
  return new MatimoError(message, ErrorCode.INVALID_PARAMETER, details);
}

function encode(content: string, name: string): Buffer {
  const encoding = ENCODINGS[name.toLowerCase()];
  if (!encoding) {
    throw invalid('Unsupported encoding', { encoding: name });
  }
  const limit = MAX_CODE[encoding];
  if (limit !== undefined && [...content].some((ch) => (ch.codePointAt(0) as number) > limit)) {
    // Node would silently write a different character instead.
    throw invalid('Content cannot be written in this encoding', { encoding: name });
  }
  return Buffer.from(content, encoding);
}

export default async function writeTool(params: WriteParams): Promise<WriteResult> {
  const { filePath, content, overwrite = false, encoding = 'utf8' } = params;
  const startTime = Date.now();

  if (!filePath) {
    throw invalid('Missing required parameter', { reason: 'filePath is required' });
  }
  if (typeof content !== 'string') {
    throw invalid('Missing required parameter', { reason: 'content must be a string' });
  }

  const resolvedPath = resolveToolPath(filePath);
  const data = encode(content, encoding);
  if (data.length > MAX_BYTES) {
    throw invalid('Content too large', { bytes: data.length, maxBytes: MAX_BYTES });
  }

  const existing = fs.lstatSync(resolvedPath, { throwIfNoEntry: false });
  if (existing?.isDirectory()) {
    throw invalid('Path is a directory', { filePath: resolvedPath });
  }

  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  try {
    // 'wx' fails if anything is there, including a file created since the check above.
    fs.writeFileSync(resolvedPath, data, { flag: overwrite === true ? 'w' : 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw invalid('File already exists', {
        filePath: resolvedPath,
        reason: 'set overwrite to true to replace it',
      });
    }
    throw error;
  }

  return {
    success: true,
    filePath: resolvedPath,
    bytesWritten: data.length,
    created: existing === undefined,
    duration: Date.now() - startTime,
  };
}
