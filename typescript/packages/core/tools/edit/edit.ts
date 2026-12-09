#!/usr/bin/env node
/**
 * Edit Tool - Edit files with insert/replace/delete/append/replace_text operations
 * Function-type tool: Exports default async function
 */

import fs from 'fs';
import { MatimoError, ErrorCode } from '@matimo/core';
import { resolveToolPath } from '@matimo/core/runtime';

interface EditParams {
  filePath: string;
  operation: string;
  content?: string;
  startLine?: number;
  endLine?: number;
  backup?: boolean;
  oldText?: string;
  newText?: string;
  replaceAll?: boolean;
}

interface EditResult {
  success: boolean;
  filePath: string;
  operation: string;
  linesAffected: number;
  backupCreated: boolean;
  backupPath?: string;
  previousContent?: string;
  newLineCount: number;
  duration: number;
  replacements?: number;
}

/** replace_text reads and writes whole files, so it has a size limit. */
const MAX_TEXT_BYTES = 10 * 1024 * 1024;

function invalid(message: string, details: Record<string, unknown>): MatimoError {
  return new MatimoError(message, ErrorCode.INVALID_PARAMETER, details);
}

function writeBackup(resolvedPath: string, content: string): string {
  // The backup name may already be a link that points outside MATIMO_FILE_ROOTS.
  const backupPath = resolveToolPath(`${resolvedPath}.backup`);
  fs.writeFileSync(backupPath, content, 'utf8');
  return backupPath;
}

/** Replace an exact piece of text. Everything else in the file is left byte for byte. */
function replaceText(params: EditParams, startTime: number): EditResult {
  const { filePath, oldText, newText, replaceAll = false, backup = true } = params;
  if (typeof oldText !== 'string' || oldText === '') {
    throw invalid('Missing required parameter', { reason: 'oldText is required' });
  }
  if (typeof newText !== 'string') {
    throw invalid('Missing required parameter', { reason: 'newText is required' });
  }

  const resolvedPath = resolveToolPath(filePath);
  const stats = fs.statSync(resolvedPath, { throwIfNoEntry: false });
  if (!stats?.isFile()) {
    throw new MatimoError('File not found', ErrorCode.FILE_NOT_FOUND, { filePath: resolvedPath });
  }
  if (stats.size > MAX_TEXT_BYTES) {
    throw invalid('File too large', { bytes: stats.size, maxBytes: MAX_TEXT_BYTES });
  }

  let original: string;
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    original = decoder.decode(fs.readFileSync(resolvedPath));
  } catch {
    throw invalid('File is not UTF-8 text', { filePath: resolvedPath });
  }

  let search = oldText;
  let replacement = newText;
  // A caller usually writes \n even when the file has Windows line endings.
  if (!original.includes(search) && original.includes('\r\n')) {
    search = oldText.replace(/\r?\n/g, '\r\n');
    replacement = newText.replace(/\r?\n/g, '\r\n');
  }

  const parts = original.split(search);
  const occurrences = parts.length - 1;
  if (occurrences === 0) {
    throw invalid('oldText not found', { filePath: resolvedPath });
  }
  if (occurrences > 1 && replaceAll !== true) {
    throw invalid('oldText is not unique', {
      occurrences,
      reason: 'include more surrounding text, or set replaceAll to true',
    });
  }

  // join, not String.replace, so `$&` in newText stays literal.
  const updated = parts.join(replacement);
  if (Buffer.byteLength(updated, 'utf8') > MAX_TEXT_BYTES) {
    throw invalid('Result too large', { maxBytes: MAX_TEXT_BYTES });
  }

  const backupPath = backup ? writeBackup(resolvedPath, original) : undefined;
  fs.writeFileSync(resolvedPath, updated, 'utf8');

  return {
    success: true,
    filePath: resolvedPath,
    operation: 'replace_text',
    linesAffected: occurrences * oldText.split('\n').length,
    backupCreated: backupPath !== undefined,
    ...(backupPath !== undefined && { backupPath }),
    previousContent: oldText,
    newLineCount: updated.split('\n').length,
    replacements: occurrences,
    duration: Date.now() - startTime,
  };
}

/**
 * Edit file with insert/replace/delete/append operations
 */
export default async function editTool(params: EditParams): Promise<EditResult> {
  const { filePath, operation, content = '', startLine, endLine, backup = true } = params;
  const startTime = Date.now();

  // Validate required parameters
  if (!filePath) {
    throw new MatimoError('Missing required parameter', ErrorCode.INVALID_PARAMETER, {
      reason: 'filePath is required',
    });
  }

  if (!operation) {
    throw new MatimoError('Missing required parameter', ErrorCode.INVALID_PARAMETER, {
      reason: 'operation is required',
    });
  }

  if (operation === 'replace_text') {
    return replaceText(params, startTime);
  }

  if (startLine === undefined) {
    throw new MatimoError('Missing required parameter', ErrorCode.INVALID_PARAMETER, {
      reason: 'startLine is required',
    });
  }

  // Resolve path
  const resolvedPath = resolveToolPath(filePath);

  // Validate file exists
  if (!fs.existsSync(resolvedPath)) {
    throw new MatimoError('File not found', ErrorCode.FILE_NOT_FOUND, {
      filePath: resolvedPath,
    });
  }

  // Approval is handled by MatimoInstance based on 'requires_approval' in YAML

  // Read original content
  const originalContent = fs.readFileSync(resolvedPath, 'utf8');
  const lines = originalContent.split('\n');

  const result: EditResult = {
    success: false,
    filePath: resolvedPath,
    operation,
    linesAffected: 0,
    backupCreated: false,
    newLineCount: 0,
    duration: 0,
  };

  const newLines: string[] = [...lines];
  let backupPath: string | undefined;
  let previousContent: string | undefined;

  // Create backup if requested
  if (backup) {
    backupPath = writeBackup(resolvedPath, originalContent);
    result.backupCreated = true;
    result.backupPath = backupPath;
  }

  // Validate line numbers (1-based)
  if (startLine < 1) {
    throw new MatimoError('Invalid line number', ErrorCode.INVALID_PARAMETER, {
      startLine,
      reason: 'startLine must be >= 1',
    });
  }

  // Convert to 0-based indexing
  const startIdx = startLine - 1;
  const endIdx = endLine ? endLine - 1 : startIdx;

  switch (operation) {
    case 'insert': {
      // Insert before startLine
      if (startIdx > newLines.length) {
        throw new MatimoError('Invalid line range', ErrorCode.INVALID_PARAMETER, {
          startLine,
          reason: `startLine ${startLine} is beyond file length ${newLines.length}`,
        });
      }
      const contentLines = content.split('\n');
      newLines.splice(startIdx, 0, ...contentLines);
      result.linesAffected = contentLines.length;
      break;
    }

    case 'replace': {
      // Replace lines from startLine to endLine
      if (startIdx >= newLines.length || endIdx >= newLines.length) {
        throw new MatimoError('Invalid line range', ErrorCode.INVALID_PARAMETER, {
          startLine,
          endLine,
          fileLineCount: newLines.length,
          reason: `Line range ${startLine}-${endLine} out of bounds`,
        });
      }
      previousContent = newLines.slice(startIdx, endIdx + 1).join('\n');
      const contentLines = content.split('\n');
      newLines.splice(startIdx, endIdx - startIdx + 1, ...contentLines);
      result.linesAffected = endIdx - startIdx + 1;
      result.previousContent = previousContent;
      break;
    }

    case 'delete': {
      // Delete lines from startLine to endLine
      if (startIdx >= newLines.length || endIdx >= newLines.length) {
        throw new MatimoError('Invalid line range', ErrorCode.INVALID_PARAMETER, {
          startLine,
          endLine,
          fileLineCount: newLines.length,
          reason: `Line range ${startLine}-${endLine} out of bounds`,
        });
      }
      previousContent = newLines.slice(startIdx, endIdx + 1).join('\n');
      newLines.splice(startIdx, endIdx - startIdx + 1);
      result.linesAffected = endIdx - startIdx + 1;
      result.previousContent = previousContent;
      break;
    }

    case 'append': {
      // Append to end of file
      const contentLines = content.split('\n');
      newLines.push(...contentLines);
      result.linesAffected = contentLines.length;
      break;
    }

    default: {
      throw new MatimoError('Unknown operation', ErrorCode.INVALID_PARAMETER, {
        operation,
        supportedOperations: ['insert', 'replace', 'delete', 'append', 'replace_text'],
      });
    }
  }

  // Write new content
  const newContent = newLines.join('\n');
  fs.writeFileSync(resolvedPath, newContent, 'utf8');

  result.success = true;
  result.newLineCount = newLines.length;
  result.duration = Date.now() - startTime;

  return result;
}
