/**
 * Notebook Edit Tool - replace, insert or delete one cell of a Jupyter notebook.
 * Mirrors: python/packages/core/src/matimo/tools/notebook_edit/notebook_edit.py
 */

import fs from 'fs';
import { randomUUID } from 'crypto';
import { MatimoError, ErrorCode, resolveToolPath } from '@matimo/core/runtime';

const MAX_BYTES = 10 * 1024 * 1024;
const OPERATIONS = ['replace', 'insert', 'delete'];
const CELL_TYPES = ['code', 'markdown', 'raw'];

interface Params {
  filePath: string;
  operation: string;
  cellIndex: number;
  cellType?: string;
  source?: string;
}

type Cell = Record<string, unknown>;

interface Notebook {
  cells: Cell[];
  nbformat: number;
  nbformat_minor?: number;
  [key: string]: unknown;
}

function invalid(message: string, details: Record<string, unknown>): MatimoError {
  return new MatimoError(message, ErrorCode.INVALID_PARAMETER, details);
}

/** Jupyter stores source as a list of lines, each keeping its newline. */
function toLines(source: string): string[] {
  return source.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

function load(resolvedPath: string): Notebook {
  const stats = fs.statSync(resolvedPath, { throwIfNoEntry: false });
  if (!stats?.isFile()) {
    throw new MatimoError('File not found', ErrorCode.FILE_NOT_FOUND, { filePath: resolvedPath });
  }
  if (stats.size > MAX_BYTES) {
    throw invalid('File too large', { bytes: stats.size, maxBytes: MAX_BYTES });
  }
  let notebook: Notebook;
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    notebook = JSON.parse(decoder.decode(fs.readFileSync(resolvedPath))) as Notebook;
  } catch {
    throw invalid('Not a Jupyter notebook', { filePath: resolvedPath });
  }
  if (!Array.isArray(notebook?.cells) || !(notebook.nbformat >= 4)) {
    throw invalid('Not a Jupyter notebook', {
      filePath: resolvedPath,
      reason: 'notebook format 4 or later is required',
    });
  }
  return notebook;
}

/** A cell of the given type, with keys in the order Jupyter writes them. */
function buildCell(previous: Cell, cellType: string, source: string): Cell {
  const { cell_type: _type, execution_count: _count, outputs: _outputs, ...rest } = previous;
  const { id, metadata = {}, source: _source, ...other } = rest;
  return {
    cell_type: cellType,
    // Old results would no longer belong to the new source.
    ...(cellType === 'code' && { execution_count: null }),
    ...(id !== undefined && { id }),
    metadata,
    ...(cellType === 'code' && { outputs: [] }),
    source: toLines(source),
    ...other,
  };
}

export default async function notebookEditTool(params: Params) {
  const { filePath, operation, cellIndex, cellType, source } = params;
  const startTime = Date.now();

  if (!filePath) {
    throw invalid('Missing required parameter', { reason: 'filePath is required' });
  }
  if (!OPERATIONS.includes(operation)) {
    throw invalid('Unknown operation', { operation, supportedOperations: OPERATIONS });
  }
  if (cellType !== undefined && !CELL_TYPES.includes(cellType)) {
    throw invalid('Unknown cellType', { cellType, supportedTypes: CELL_TYPES });
  }
  if (operation !== 'delete' && typeof source !== 'string') {
    throw invalid('Missing required parameter', { reason: 'source is required' });
  }
  if (operation === 'insert' && cellType === undefined) {
    throw invalid('Missing required parameter', { reason: 'cellType is required to insert' });
  }

  const resolvedPath = resolveToolPath(filePath);
  const notebook = load(resolvedPath);
  const { cells } = notebook;

  // Inserting may also place a cell after the last one.
  const last = operation === 'insert' ? cells.length : cells.length - 1;
  if (!Number.isInteger(cellIndex) || cellIndex < 0 || cellIndex > last) {
    throw invalid('Invalid cellIndex', { cellIndex, cellCount: cells.length });
  }

  if (operation === 'delete') {
    cells.splice(cellIndex, 1);
  } else if (operation === 'replace') {
    const current = cells[cellIndex];
    cells[cellIndex] = buildCell(
      current,
      cellType ?? String(current.cell_type),
      source as string
    );
  } else {
    // Cell ids exist from format 4.5.
    const needsId = notebook.nbformat > 4 || (notebook.nbformat_minor ?? 0) >= 5;
    const seed: Cell = needsId ? { id: randomUUID().slice(0, 8) } : {};
    cells.splice(cellIndex, 0, buildCell(seed, cellType as string, source as string));
  }

  fs.writeFileSync(resolvedPath, `${JSON.stringify(notebook, null, 1)}\n`, 'utf8');

  return {
    success: true,
    filePath: resolvedPath,
    operation,
    cellIndex,
    cellCount: cells.length,
    duration: Date.now() - startTime,
  };
}
