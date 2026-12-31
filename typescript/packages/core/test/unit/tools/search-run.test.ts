import fs from 'fs';
import os from 'os';
import path from 'path';
import searchTool from '../../../tools/search/search';

describe('Search tool: finds files in a real folder (including on Windows)', () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-search-'));
    fs.mkdirSync(path.join(dir, 'src', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.js'), 'const needle = 1;\n');
    fs.writeFileSync(path.join(dir, 'src', 'deep', 'b.js'), 'const needle = 2;\n');
    fs.writeFileSync(path.join(dir, 'src', 'c.txt'), 'needle in text\n');
  });
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('matches the default pattern across subfolders', async () => {
    const r = await searchTool({ query: 'needle', directory: dir });
    expect(r.filesSearched).toBe(3);
    expect(r.totalMatches).toBe(3);
  });

  it('honours a file pattern', async () => {
    const r = await searchTool({ query: 'needle', directory: dir, filePattern: '**/*.js' });
    expect(r.filesSearched).toBe(2);
  });
});
