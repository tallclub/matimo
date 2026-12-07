/**
 * Command line parsing shared by the execute and execute_start tools.
 *
 * Mirrors: python/packages/core/src/matimo/executors/command_line.py
 */

import fs from 'fs';
import path from 'path';
import { MatimoError, ErrorCode } from '../errors/matimo-error.js';

/**
 * Basic injection detection - checks for common shell metacharacters
 * that could be used for command injection attacks
 */
export function detectCommandInjection(command: string): boolean {
  // Common injection patterns: command chaining, redirection, substitution
  // Note: $\w+ pattern is handled separately below
  const dangerousPatterns = [
    /[\r\n\0]/, // Newline / CR / NUL: command separators in sh, never legitimate in one command
    /;/, // Command separator
    /\|/, // Pipe
    /&/, // Background/AND
    /`/, // Command substitution (backticks)
    /\$\(/, // Command substitution ($(command))
    /</, // Input redirection
    />/, // Output redirection
    /\$\{/, // Variable expansion ${VAR}
  ];

  // Allow some safe variable expansions like $HOME, $PATH, but flag suspicious ones
  const safeVars = /^\$(HOME|PATH|USER|PWD|SHELL|LANG|TERM)$/i;

  // Check for dangerous patterns first
  for (const pattern of dangerousPatterns) {
    if (pattern.test(command)) {
      return true;
    }
  }

  // Special handling for environment variables: allow safe ones, flag suspicious ones
  const variablePattern = /\$\w+/g;
  const variables = command.match(variablePattern);
  if (variables) {
    for (const variable of variables) {
      if (!safeVars.test(variable)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Split a command line into argv the way a POSIX shell would for quoting only:
 * whitespace separates arguments, single and double quotes group, and a
 * backslash escapes the next character (not on Windows, where it is a path
 * separator). No expansion, globbing, or operators are interpreted.
 */
export function splitCommand(command: string): string[] {
  const args: string[] = [];
  let current = '';
  let inArg = false;
  let quote: '"' | "'" | null = null;
  const backslashEscapes = process.platform !== 'win32';

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (
        ch === '\\' &&
        quote === '"' &&
        backslashEscapes &&
        '"\\'.includes(command[i + 1] ?? '')
      ) {
        current += command[++i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inArg = true;
    } else if (ch === '\\' && backslashEscapes && i + 1 < command.length) {
      current += command[++i];
      inArg = true;
    } else if (/\s/.test(ch)) {
      if (inArg) {
        args.push(current);
        current = '';
        inArg = false;
      }
    } else {
      current += ch;
      inArg = true;
    }
  }
  if (quote) {
    throw new MatimoError('Unterminated quote in command', ErrorCode.INVALID_PARAMETER, {
      reason: 'Command has an unmatched quote character',
    });
  }
  if (inArg) args.push(current);
  return args;
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The argv for running `command` with `args`, without a shell.
 *
 * `command` is split as above, with one exception: when `args` are given and the whole of
 * `command` is the full path of an existing file, it is the program. So an unquoted
 * `C:\Program Files\nodejs\node.exe` or `/opt/My Tools/run` is not cut at the space.
 */
export function commandArgv(command: string, args: string[] = []): string[] {
  if (args.length > 0 && path.isAbsolute(command) && isFile(command)) {
    return [command, ...args];
  }
  return [...splitCommand(command), ...args];
}
