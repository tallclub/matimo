/**
 * Find Files Tool - list files whose path matches a glob, by the same rules as search.
 * Mirrors: python/packages/core/src/matimo/tools/find_files/find_files.py
 */

import fs from 'fs';
import path from 'path';
import { MatimoError, ErrorCode, matchFiles, resolveToolPath } from '@matimo/core/runtime';

const DEFAULT_MAX_RESULTS = 100;
const MAX_RESULTS = 1000;

interface FindFilesParams {
  pattern: string;
  directory?: string;
  excludePatterns?: string[];
  maxResults?: number;
}

interface FindFilesResult {
  success: boolean;
  directory: string;
  pattern: string;
  files: string[];
  totalMatches: number;
  truncated: boolean;
  duration: number;
}

function invalid(message: string, details: Record<string, unknown>): MatimoError {
  return new MatimoError(message, ErrorCode.INVALID_PARAMETER, details);
}

function insideRoots(filePath: string): boolean {
  try {
    // A symlink inside the directory may point outside MATIMO_FILE_ROOTS.
    resolveToolPath(filePath);
    return true;
  } catch {
    return false;
  }
}

export default async function findFilesTool(params: FindFilesParams): Promise<FindFilesResult> {
  const { pattern, directory = '.', excludePatterns = [], maxResults } = params;
  const startTime = Date.now();

  if (!pattern) {
    throw invalid('Missing required parameter', { reason: 'pattern is required' });
  }
  const limit = Math.min(Number(maxResults ?? DEFAULT_MAX_RESULTS), MAX_RESULTS);
  if (!Number.isInteger(limit) || limit < 1) {
    throw invalid('Invalid maxResults', { reason: 'maxResults must be a positive integer' });
  }

  const resolvedDir = resolveToolPath(directory);
  const stats = fs.statSync(resolvedDir, { throwIfNoEntry: false });
  if (!stats) {
    throw new MatimoError('Directory not found', ErrorCode.FILE_NOT_FOUND, {
      directory: resolvedDir,
    });
  }
  if (!stats.isDirectory()) {
    throw invalid('Not a directory', { directory: resolvedDir });
  }

  let found: string[];
  try {
    found = await matchFiles(resolvedDir, pattern, excludePatterns);
  } catch {
    throw invalid('Invalid glob pattern', { pattern, baseDirectory: resolvedDir });
  }

  const files = found
    .filter(insideRoots)
    .map((file) => path.relative(resolvedDir, file).split(path.sep).join('/'))
    .sort();

  return {
    success: true,
    directory: resolvedDir,
    pattern,
    files: files.slice(0, limit),
    totalMatches: files.length,
    truncated: files.length > limit,
    duration: Date.now() - startTime,
  };
}
