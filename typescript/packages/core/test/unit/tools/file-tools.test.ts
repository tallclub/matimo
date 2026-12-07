/**
 * write, edit replace_text and find_files.
 * Keep the case tables in step with python/packages/core/tests/unit/test_file_tools.py.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import writeTool from '../../../tools/write/write';
import editTool from '../../../tools/edit/edit';
import findFilesTool from '../../../tools/find_files/find_files';
import { ErrorCode } from '../../../src/errors/matimo-error';
import { FILE_ROOTS_ENV } from '../../../src/policy/file-roots';

const INVALID = expect.objectContaining({ code: ErrorCode.INVALID_PARAMETER });

let dir: string;
const savedRoots = process.env[FILE_ROOTS_ENV];

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-files-')));
  delete process.env[FILE_ROOTS_ENV];
});

afterEach(() => {
  if (savedRoots === undefined) delete process.env[FILE_ROOTS_ENV];
  else process.env[FILE_ROOTS_ENV] = savedRoots;
  fs.rmSync(dir, { recursive: true, force: true });
});

const file = (name: string) => path.join(dir, name);
const put = (name: string, content: string | Buffer) => {
  fs.mkdirSync(path.dirname(file(name)), { recursive: true });
  fs.writeFileSync(file(name), content);
};
const bytes = (name: string) => fs.readFileSync(file(name)).toString('binary');

describe('write', () => {
  it('creates a file and its folders', async () => {
    const result = await writeTool({ filePath: file('a/b/new.txt'), content: 'héllo\n' });
    expect(result).toMatchObject({ success: true, created: true, bytesWritten: 7 });
    expect(fs.readFileSync(file('a/b/new.txt'), 'utf8')).toBe('héllo\n');
  });

  it('keeps an existing file unless overwrite is true', async () => {
    put('a.txt', 'old');
    await expect(writeTool({ filePath: file('a.txt'), content: 'new' })).rejects.toThrow(INVALID);
    expect(bytes('a.txt')).toBe('old');
    const result = await writeTool({ filePath: file('a.txt'), content: 'new', overwrite: true });
    expect(result.created).toBe(false);
    expect(bytes('a.txt')).toBe('new');
  });

  it.each([
    ['utf8', 'é', 2],
    ['utf16', 'é', 2],
    ['latin1', 'é', 1],
    ['ascii', 'e', 1],
  ])('writes %s', async (encoding, content, size) => {
    const result = await writeTool({ filePath: file('e.txt'), content, encoding });
    expect(result.bytesWritten).toBe(size);
  });

  it.each([
    ['no path', { filePath: '', content: 'x' }],
    ['no content', { filePath: 'x', content: undefined as unknown as string }],
    ['unknown encoding', { filePath: 'x', content: 'x', encoding: 'ebcdic' }],
    ['text ascii cannot hold', { filePath: 'x', content: 'é', encoding: 'ascii' }],
    ['text latin1 cannot hold', { filePath: 'x', content: '€', encoding: 'latin1' }],
    ['over 10 MB', { filePath: 'x', content: 'x'.repeat(10 * 1024 * 1024 + 1) }],
  ])('rejects %s', async (_name, params) => {
    const filePath = params.filePath ? file(params.filePath) : '';
    await expect(writeTool({ ...params, filePath })).rejects.toThrow(INVALID);
    expect(fs.existsSync(file('x'))).toBe(false);
  });

  it('rejects a directory', async () => {
    await expect(writeTool({ filePath: dir, content: 'x', overwrite: true })).rejects.toThrow(
      INVALID
    );
  });

  it('stays inside the file roots', async () => {
    put('root/keep', '');
    process.env[FILE_ROOTS_ENV] = file('root');
    await expect(writeTool({ filePath: file('out.txt'), content: 'x' })).rejects.toThrow(
      expect.objectContaining({ code: ErrorCode.POLICY_DENIED })
    );
    expect(fs.existsSync(file('out.txt'))).toBe(false);
  });
});

describe('edit replace_text', () => {
  const replace = (extra: Record<string, unknown>) =>
    editTool({ filePath: file('t.txt'), operation: 'replace_text', backup: false, ...extra });

  // name, before, oldText, newText, replaceAll, after
  const CASES: [string, string, string, string, boolean, string][] = [
    ['one occurrence', 'a = 1\nb = 2\n', 'b = 2', 'b = 3', false, 'a = 1\nb = 3\n'],
    ['every occurrence', 'x x x', 'x', 'y', true, 'y y y'],
    ['removal', 'keep DROP keep', ' DROP', '', false, 'keep keep'],
    ['dollar signs stay literal', 'price', 'price', "$& $1 $'", false, "$& $1 $'"],
    ['pattern characters are literal', 'f(a.*b)', '(a.*b)', '()', false, 'f()'],
    ['LF text in a CRLF file', 'a\r\nb\r\nc\r\n', 'a\nb', 'A\nB', false, 'A\r\nB\r\nc\r\n'],
    ['LF endings are kept', 'a\nb\n', 'b', 'c', false, 'a\nc\n'],
    ['a byte order mark is kept', '﻿a', 'a', 'b', false, '﻿b'],
  ];

  it.each(CASES)('handles %s', async (_name, before, oldText, newText, replaceAll, after) => {
    put('t.txt', before);
    const result = await replace({ oldText, newText, replaceAll });
    expect(fs.readFileSync(file('t.txt'), 'utf8')).toBe(after);
    expect(result.success).toBe(true);
  });

  it('reports what it did and writes a backup by default', async () => {
    put('t.txt', 'one\ntwo\none\n');
    const result = await editTool({
      filePath: file('t.txt'),
      operation: 'replace_text',
      oldText: 'one',
      newText: '1',
      replaceAll: true,
    });
    expect(result).toMatchObject({ replacements: 2, linesAffected: 2, newLineCount: 4 });
    expect(fs.readFileSync(result.backupPath as string, 'utf8')).toBe('one\ntwo\none\n');
  });

  it.each([
    ['text that is missing', { oldText: 'zzz', newText: 'y' }],
    ['text that is not unique', { oldText: 'a', newText: 'y' }],
    ['empty oldText', { oldText: '', newText: 'y' }],
    ['missing newText', { oldText: 'a' }],
  ])('rejects %s and leaves the file alone', async (_name, extra) => {
    put('t.txt', 'a a');
    await expect(replace(extra)).rejects.toThrow(INVALID);
    expect(bytes('t.txt')).toBe('a a');
    expect(fs.existsSync(file('t.txt.backup'))).toBe(false);
  });

  it('rejects a file that is not UTF-8 without damaging it', async () => {
    put('t.txt', Buffer.from([0x61, 0xff, 0x62]));
    await expect(replace({ oldText: 'a', newText: 'b' })).rejects.toThrow(INVALID);
    expect([...fs.readFileSync(file('t.txt'))]).toEqual([0x61, 0xff, 0x62]);
  });

  it('reports a missing file', async () => {
    await expect(replace({ oldText: 'a', newText: 'b' })).rejects.toThrow(
      expect.objectContaining({ code: ErrorCode.FILE_NOT_FOUND })
    );
  });

  it('still requires startLine for line operations', async () => {
    put('t.txt', 'a');
    await expect(editTool({ filePath: file('t.txt'), operation: 'delete' })).rejects.toThrow(
      INVALID
    );
  });
});

describe('find_files', () => {
  const FILES = [
    'b.ts',
    'a.ts',
    'readme.md',
    'src/c.ts',
    'src/deep/d.ts',
    '.env',
    'node_modules/x/index.ts',
  ];
  beforeEach(() => FILES.forEach((name) => put(name, '')));

  const CASES: [string, string[], string[]][] = [
    ['*.ts', [], ['a.ts', 'b.ts', 'src/c.ts', 'src/deep/d.ts']],
    ['src/*.ts', [], ['src/c.ts']],
    ['*.{ts,md}', ['src/**'], ['a.ts', 'b.ts', 'readme.md']],
    ['node_modules/**/*.ts', [], ['node_modules/x/index.ts']],
    ['.env', [], ['.env']],
    ['*.py', [], []],
  ];

  it.each(CASES)('%s excluding %j', async (pattern, excludePatterns, expected) => {
    const result = await findFilesTool({ pattern, directory: dir, excludePatterns });
    expect(result.files).toEqual(expected);
    expect(result).toMatchObject({ totalMatches: expected.length, truncated: false });
  });

  it('limits the names returned but counts every match', async () => {
    const result = await findFilesTool({ pattern: '*.ts', directory: dir, maxResults: 2 });
    expect(result).toMatchObject({ files: ['a.ts', 'b.ts'], totalMatches: 4, truncated: true });
  });

  it.each([
    ['no pattern', { pattern: '' }],
    ['zero maxResults', { pattern: '*', maxResults: 0 }],
    ['a fractional maxResults', { pattern: '*', maxResults: 1.5 }],
  ])('rejects %s', async (_name, params) => {
    await expect(findFilesTool({ directory: dir, ...params })).rejects.toThrow(INVALID);
  });

  it('rejects a file given as the directory', async () => {
    await expect(findFilesTool({ pattern: '*', directory: file('a.ts') })).rejects.toThrow(INVALID);
  });

  it('reports a missing directory', async () => {
    await expect(findFilesTool({ pattern: '*', directory: file('nope') })).rejects.toThrow(
      expect.objectContaining({ code: ErrorCode.FILE_NOT_FOUND })
    );
  });

  it('stays inside the file roots', async () => {
    process.env[FILE_ROOTS_ENV] = file('src');
    await expect(findFilesTool({ pattern: '*', directory: dir })).rejects.toThrow(
      expect.objectContaining({ code: ErrorCode.POLICY_DENIED })
    );
  });
});
