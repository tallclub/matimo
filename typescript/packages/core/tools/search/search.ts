#!/usr/bin/env node
/**
 * Search Tool - Search files with native Node.js fs and regex
 * Function-type tool: Exports default async function
 */

import fs from 'fs';
import path from 'path';
import { glob } from 'glob';
import { MatimoError, ErrorCode, getGlobalMatimoLogger } from '@matimo/core';
import { resolveToolPath } from '@matimo/core/runtime';

interface SearchMatch {
  filePath: string;
  lineNumber: number;
  lineContent: string;
  matchIndex: number;
  context: string[];
}

interface SearchParams {
  query: string;
  directory?: string;
  filePattern?: string;
  isRegex?: boolean;
  caseSensitive?: boolean;
  maxResults?: number;
  contextLines?: number;
  excludePatterns?: string[];
}

interface SearchResult {
  success: boolean;
  query: string;
  directory: string;
  pattern: string;
  matches: SearchMatch[];
  totalMatches: number;
  filesSearched: number;
  duration: number;
  truncated: boolean;
}

/** glob reads a backslash as an escape, so Windows separators must become forward slashes. */
function toGlobPath(pattern: string): string {
  return path.sep === '\\' ? pattern.replace(/\\/g, '/') : pattern;
}

/** Skipped unless filePattern names the folder. */
const DEFAULT_SKIPPED = ['node_modules', '.git'];

/** A pattern without a slash, such as *.ts, matches at any depth. */
function anyDepth(pattern: string): string {
  return pattern.includes('/') ? pattern : `**/${pattern}`;
}

/**
 * Exclude patterns are relative to the searched directory. A pattern written relative to the
 * working directory (how they matched up to 0.4.1) is accepted too.
 */
function toIgnorePatterns(
  excludePatterns: string[],
  filePattern: string,
  searchDir: string
): string[] {
  const fromCwd = toGlobPath(path.relative(process.cwd(), searchDir));
  const named = filePattern.split('/');
  const defaults = DEFAULT_SKIPPED.filter((dir) => !named.includes(dir)).map(
    (dir) => `**/${dir}/**`
  );
  const requested = excludePatterns.flatMap((raw) => {
    const pattern = toGlobPath(raw);
    return fromCwd && pattern.startsWith(`${fromCwd}/`)
      ? [pattern, pattern.slice(fromCwd.length + 1)]
      : [anyDepth(pattern)];
  });
  return [...defaults, ...requested];
}

/**
 * Search files for pattern matches
 */
export default async function searchTool(params: SearchParams): Promise<SearchResult> {
  const logger = getGlobalMatimoLogger();
  const {
    query,
    directory = '.',
    filePattern = '**/*',
    isRegex = false,
    caseSensitive = false,
    maxResults = 50,
    contextLines = 2,
  } = params;

  const excludePatterns = params.excludePatterns;

  const startTime = Date.now();

  logger.debug('Search tool invoked', {
    query: query.substring(0, 100),
    directory,
    isRegex,
    caseSensitive,
    maxResults,
  });

  // Validate required parameter
  if (!query) {
    logger.error('Search tool: Missing required parameter', {
      reason: 'query is required',
    });
    throw new MatimoError('Missing required parameter', ErrorCode.INVALID_PARAMETER, {
      reason: 'query is required',
    });
  }

  // Resolve directory
  const resolvedDir = resolveToolPath(directory);

  if (!fs.existsSync(resolvedDir)) {
    logger.error('Search tool: Directory not found', {
      directory: resolvedDir,
    });
    throw new MatimoError('Directory not found', ErrorCode.FILE_NOT_FOUND, {
      directory: resolvedDir,
    });
  }

  // Build search pattern
  let searchRegex: RegExp;
  try {
    if (isRegex) {
      searchRegex = new RegExp(query, caseSensitive ? 'g' : 'gi');
    } else {
      const escapedQuery = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      searchRegex = new RegExp(escapedQuery, caseSensitive ? 'g' : 'gi');
    }
  } catch {
    throw new MatimoError('Invalid regex pattern', ErrorCode.INVALID_PARAMETER, {
      pattern: query,
      isRegex,
    });
  }

  // Enforce max results cap
  const safeMaxResults = Math.min(maxResults, 1000);

  // Find files matching pattern. The directory is passed as `cwd` rather than joined into the
  // pattern, so its name is never read as glob syntax (`[id]`, Windows backslashes).
  let files: string[] = [];

  try {
    // posix.join keeps a leading slash from turning the pattern into an absolute path.
    const given = toGlobPath(filePattern);
    const pattern = path.posix.join('.', anyDepth(given));

    files = await glob(pattern, {
      cwd: resolvedDir,
      nodir: true,
      absolute: true,
      ignore: toIgnorePatterns(excludePatterns ?? [], pattern, resolvedDir),
    });
  } catch {
    throw new MatimoError('Invalid glob pattern', ErrorCode.INVALID_PARAMETER, {
      pattern: filePattern,
      baseDirectory: resolvedDir,
    });
  }

  const matches: SearchMatch[] = [];
  let filesSearched = 0;

  // Search each file
  for (const filePath of files) {
    if (matches.length >= safeMaxResults) break;

    // A symlink inside the searched directory may point outside MATIMO_FILE_ROOTS.
    try {
      resolveToolPath(filePath);
    } catch {
      continue;
    }

    try {

      // Skip binary files
      const stats = fs.statSync(filePath);
      if (stats.size > 5 * 1024 * 1024) continue; // Skip files > 5MB

      filesSearched++;
      const content = fs.readFileSync(filePath, 'utf8');
      const lines = content.split('\n');

      for (let lineNum = 0; lineNum < lines.length; lineNum++) {
        if (matches.length >= safeMaxResults) break;

        const line = lines[lineNum];
        const lineContent = line.trim();
        const match = searchRegex.exec(line);

        if (match) {
          // Get context lines
          const contextStart = Math.max(0, lineNum - contextLines);
          const contextEnd = Math.min(lines.length, lineNum + contextLines + 1);
          const context = lines.slice(contextStart, contextEnd);

          matches.push({
            filePath,
            lineNumber: lineNum + 1,
            lineContent,
            matchIndex: match.index,
            context,
          });

          // Reset regex for next exec
          searchRegex.lastIndex = 0;
        }
      }
    } catch {
      // Skip files that can't be read
      continue;
    }
  }

  const result: SearchResult = {
    success: true,
    query,
    directory: resolvedDir,
    pattern: filePattern,
    matches,
    totalMatches: matches.length,
    filesSearched,
    duration: Date.now() - startTime,
    truncated: matches.length >= safeMaxResults && files.length > filesSearched,
  };

  return result;
}
