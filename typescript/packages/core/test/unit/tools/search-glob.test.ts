/**
 * Exercises the search tool's real glob walk (file pattern + exclude patterns),
 * so a glob major-version upgrade is covered end to end, not just the YAML.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import searchTool from '../../../tools/search/search';
import { ErrorCode } from '../../../src/errors/matimo-error';

describe('search tool glob walk', () => {
  let base: string;

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-search-glob-')));
    fs.mkdirSync(path.join(base, 'src', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(base, 'vendor'));
    fs.writeFileSync(path.join(base, 'src', 'a.ts'), 'const NEEDLE = 1;\n');
    fs.writeFileSync(path.join(base, 'src', 'nested', 'b.ts'), 'export const NEEDLE = 2;\n');
    fs.writeFileSync(path.join(base, 'src', 'c.md'), 'NEEDLE in markdown\n');
    fs.writeFileSync(path.join(base, 'vendor', 'd.ts'), 'NEEDLE in vendor\n');
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  const relFiles = (r: { matches: { filePath: string }[] }) =>
    r.matches.map((m) => path.relative(base, m.filePath).split(path.sep).join('/')).sort();

  it('matches files by pattern across nested directories', async () => {
    const result = await searchTool({ query: 'NEEDLE', directory: base, filePattern: '**/*.ts' });
    expect(result.success).toBe(true);
    expect(relFiles(result)).toEqual(['src/a.ts', 'src/nested/b.ts', 'vendor/d.ts']);
  });

  it('honours excludePatterns', async () => {
    const result = await searchTool({
      query: 'NEEDLE',
      directory: base,
      filePattern: '**/*.ts',
      excludePatterns: ['**/vendor/**', '**/nested/**'],
    });
    expect(relFiles(result)).toEqual(['src/a.ts']);
  });

  it('searches every subfolder when no filePattern is given', async () => {
    const result = await searchTool({ query: 'NEEDLE', directory: base });
    expect(result.filesSearched).toBe(4);
    expect(relFiles(result)).toEqual(['src/a.ts', 'src/c.md', 'src/nested/b.ts', 'vendor/d.ts']);
  });

  it('reads excludePatterns relative to the searched directory', async () => {
    const result = await searchTool({
      query: 'NEEDLE',
      directory: base,
      filePattern: '**/*.ts',
      excludePatterns: ['vendor/**', 'src/nested/**'],
    });
    expect(relFiles(result)).toEqual(['src/a.ts']);
  });

  it('accepts excludePatterns written with the platform separator or as absolute paths', async () => {
    const result = await searchTool({
      query: 'NEEDLE',
      directory: base,
      filePattern: '**/*.ts',
      excludePatterns: [path.join('src', 'nested', '**'), path.join(base, 'vendor', '**')],
    });
    expect(relFiles(result)).toEqual(['src/a.ts']);
  });

  it('still accepts excludePatterns written relative to the working directory', async () => {
    const cwd = jest.spyOn(process, 'cwd').mockReturnValue(base);
    try {
      const result = await searchTool({
        query: 'NEEDLE',
        directory: path.join(base, 'src'),
        filePattern: '**/*.ts',
        excludePatterns: ['src/nested/**'],
      });
      expect(relFiles(result)).toEqual(['src/a.ts']);
    } finally {
      cwd.mockRestore();
    }
  });

  it('treats glob characters in the directory name literally', async () => {
    const dir = path.join(base, 'app (v2)', '[id]', '{a,b}');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'page.ts'), 'NEEDLE\n');
    const result = await searchTool({ query: 'NEEDLE', directory: dir, filePattern: '*.ts' });
    expect(relFiles(result)).toEqual(['app (v2)/[id]/{a,b}/page.ts']);
  });

  it('keeps a pattern with a leading slash inside the searched directory', async () => {
    const result = await searchTool({ query: 'NEEDLE', directory: base, filePattern: '/src/*.ts' });
    expect(relFiles(result)).toEqual(['src/a.ts']);
  });

  it('returns from a tree with a directory cycle', async () => {
    // A junction on Windows (what pnpm creates), a symlink elsewhere.
    fs.symlinkSync(base, path.join(base, 'src', 'loop'), 'junction');
    const result = await searchTool({ query: 'NEEDLE', directory: base, filePattern: '**/*.ts' });
    expect(relFiles(result)).toEqual(['src/a.ts', 'src/nested/b.ts', 'vendor/d.ts']);
  });

  it('supports brace patterns', async () => {
    const result = await searchTool({
      query: 'NEEDLE',
      directory: base,
      filePattern: 'src/*.{ts,md}',
    });
    expect(relFiles(result)).toEqual(['src/a.ts', 'src/c.md']);
  });

  it('returns no matches when the pattern matches no files', async () => {
    const result = await searchTool({ query: 'NEEDLE', directory: base, filePattern: '**/*.py' });
    expect(result.matches).toEqual([]);
    expect(result.filesSearched).toBe(0);
  });

  it('rejects a missing directory before walking', async () => {
    await expect(
      searchTool({ query: 'NEEDLE', directory: path.join(base, 'nope') })
    ).rejects.toMatchObject({ code: ErrorCode.FILE_NOT_FOUND });
  });
});

// Keep this table in step with python/packages/core/tests/unit/test_search_tool.py.
describe('search tool matching rules', () => {
  let base: string;

  beforeAll(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-search-rules-')));
    for (const file of [
      'top.ts',
      'src/a.ts',
      'src/c.md',
      'src/nested/b.ts',
      'dist/out.ts',
      '.env',
      '.github/ci.ts',
      'node_modules/dep/index.ts',
      '.git/hook.ts',
    ]) {
      fs.mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
      fs.writeFileSync(path.join(base, file), 'NEEDLE\n');
    }
  });

  afterAll(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it.each<[string | undefined, string[] | undefined, string[]]>([
    ['*.ts', undefined, ['dist/out.ts', 'src/a.ts', 'src/nested/b.ts', 'top.ts']],
    ['**/*.ts', undefined, ['dist/out.ts', 'src/a.ts', 'src/nested/b.ts', 'top.ts']],
    [undefined, undefined, ['dist/out.ts', 'src/a.ts', 'src/c.md', 'src/nested/b.ts', 'top.ts']],
    ['src/*.ts', undefined, ['src/a.ts']],
    ['./src/**/*.ts', undefined, ['src/a.ts', 'src/nested/b.ts']],
    ['*.{md,ts}', undefined, ['dist/out.ts', 'src/a.ts', 'src/c.md', 'src/nested/b.ts', 'top.ts']],
    ['src/{a,nested/b}.ts', undefined, ['src/a.ts', 'src/nested/b.ts']],
    ['.env', undefined, ['.env']],
    ['.github/*.ts', undefined, ['.github/ci.ts']],
    ['node_modules/**/*.ts', undefined, ['node_modules/dep/index.ts']],
    ['*.ts', ['dist/**'], ['src/a.ts', 'src/nested/b.ts', 'top.ts']],
    ['*.ts', ['a.ts'], ['dist/out.ts', 'src/nested/b.ts', 'top.ts']],
    ['*.ts', ['src/*'], ['dist/out.ts', 'src/nested/b.ts', 'top.ts']],
    ['*.ts', ['**/nested/**'], ['dist/out.ts', 'src/a.ts', 'top.ts']],
  ])('filePattern %j, excludePatterns %j', async (filePattern, excludePatterns, expected) => {
    const result = await searchTool({
      query: 'NEEDLE',
      directory: base,
      filePattern,
      excludePatterns,
    });
    const found = result.matches
      .map((m) => path.relative(base, m.filePath).split(path.sep).join('/'))
      .sort();
    expect(found).toEqual(expected);
  });
});
