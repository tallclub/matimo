/**
 * notebook_edit.
 * Keep in step with python/packages/core/tests/unit/test_notebook_edit.py.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import notebookEdit from '../../../tools/notebook_edit/notebook_edit';
import { ErrorCode } from '../../../src/errors/matimo-error';

const INVALID = expect.objectContaining({ code: ErrorCode.INVALID_PARAMETER });

const NOTEBOOK = {
  cells: [
    { cell_type: 'markdown', id: 'a', metadata: {}, source: ['# Title'] },
    {
      cell_type: 'code',
      execution_count: 4,
      id: 'b',
      metadata: { tags: ['keep'] },
      outputs: [{ output_type: 'stream', name: 'stdout', text: ['1\n'] }],
      source: ['print(1)'],
    },
  ],
  metadata: { kernelspec: { name: 'python3' } },
  nbformat: 4,
  nbformat_minor: 5,
};

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-nb-'));
  file = path.join(dir, 'n.ipynb');
  fs.writeFileSync(file, JSON.stringify(NOTEBOOK, null, 1));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const load = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const run = (extra: Record<string, unknown>) =>
  notebookEdit({ filePath: file, operation: 'replace', cellIndex: 0, ...extra });

describe('notebook_edit', () => {
  it('replaces a code cell and drops its old results', async () => {
    const result = await run({ cellIndex: 1, source: 'x = 2\nprint("é")\n' });
    expect(result).toMatchObject({ success: true, cellCount: 2 });
    expect(load().cells[1]).toEqual({
      cell_type: 'code',
      execution_count: null,
      id: 'b',
      metadata: { tags: ['keep'] },
      outputs: [],
      source: ['x = 2\n', 'print("é")\n'],
    });
    expect(load().metadata).toEqual(NOTEBOOK.metadata);
  });

  it('changes the type of a cell', async () => {
    await run({ cellIndex: 1, cellType: 'markdown', source: 'text' });
    expect(load().cells[1]).toEqual({
      cell_type: 'markdown',
      id: 'b',
      metadata: { tags: ['keep'] },
      source: ['text'],
    });
  });

  it.each([0, 2])('inserts a cell at %i', async (cellIndex) => {
    const result = await run({ operation: 'insert', cellIndex, cellType: 'code', source: 'y' });
    expect(result.cellCount).toBe(3);
    const cell = load().cells[cellIndex];
    expect(cell).toMatchObject({ cell_type: 'code', outputs: [], source: ['y'] });
    expect(cell.id).toMatch(/^[0-9a-f]{8}$/);
  });

  it('adds no cell id before format 4.5', async () => {
    fs.writeFileSync(file, JSON.stringify({ ...NOTEBOOK, cells: [], nbformat_minor: 4 }));
    await run({ operation: 'insert', cellType: 'raw', source: '' });
    expect(load().cells[0]).toEqual({ cell_type: 'raw', metadata: {}, source: [] });
  });

  it('deletes a cell and ends the file with a newline', async () => {
    const result = await run({ operation: 'delete', cellIndex: 0 });
    expect(result.cellCount).toBe(1);
    expect(load().cells[0].id).toBe('b');
    expect(fs.readFileSync(file, 'utf8').endsWith('}\n')).toBe(true);
  });

  it.each([
    ['an unknown operation', { operation: 'move' }],
    ['an unknown cell type', { cellType: 'sql', source: 'x' }],
    ['replace without source', {}],
    ['insert without a type', { operation: 'insert', source: 'x' }],
    ['an index past the end', { cellIndex: 2, source: 'x' }],
    ['a negative index', { operation: 'delete', cellIndex: -1 }],
    ['a fractional index', { operation: 'delete', cellIndex: 0.5 }],
  ])('rejects %s and leaves the file alone', async (_name, extra) => {
    const before = fs.readFileSync(file, 'utf8');
    await expect(run(extra)).rejects.toThrow(INVALID);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it.each([
    ['text', 'not json'],
    ['other JSON', '{"a": 1}'],
    ['format 3', '{"nbformat": 3, "cells": []}'],
  ])('rejects %s', async (_name, content) => {
    fs.writeFileSync(file, content);
    await expect(run({ source: 'x' })).rejects.toThrow(INVALID);
  });

  it('reports a missing file and a missing path', async () => {
    await expect(run({ filePath: path.join(dir, 'no.ipynb'), source: 'x' })).rejects.toThrow(
      expect.objectContaining({ code: ErrorCode.FILE_NOT_FOUND })
    );
    await expect(run({ filePath: '', source: 'x' })).rejects.toThrow(INVALID);
  });
});
