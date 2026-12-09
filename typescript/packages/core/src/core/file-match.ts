/**
 * The file matching rules shared by the search and find_files tools.
 *
 * Mirrors: python/packages/core/src/matimo/core/file_match.py
 */

import path from 'path';
import { glob } from 'glob';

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
 * Absolute paths of the files under searchDir that filePattern selects. The directory is passed
 * as `cwd` rather than joined into the pattern, so its name is never read as glob syntax
 * (`[id]`, Windows backslashes).
 */
export async function matchFiles(
  searchDir: string,
  filePattern: string,
  excludePatterns: string[] = []
): Promise<string[]> {
  // posix.join keeps a leading slash from turning the pattern into an absolute path.
  const pattern = path.posix.join('.', anyDepth(toGlobPath(filePattern)));
  return glob(pattern, {
    cwd: searchDir,
    nodir: true,
    absolute: true,
    ignore: toIgnorePatterns(excludePatterns, pattern, searchDir),
  });
}
