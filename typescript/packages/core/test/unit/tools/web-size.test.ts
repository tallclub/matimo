import http from 'http';
import type { AddressInfo } from 'net';
import { gzipSync } from 'zlib';
import webTool from '../../../tools/web/web';

// The responses come from a real local server, so axios decodes them as it does in production.
// The SSRF guard would refuse that server. web-ssrf.test.ts covers the guard.
jest.mock('@matimo/core/runtime', () => ({
  ...jest.requireActual('@matimo/core/runtime'),
  isBlockedUrl: () => false,
  ssrfHttpAgent: undefined,
  ssrfHttpsAgent: undefined,
}));

const HTML = '<p class="a">"quoted" and\n\tescaped \\ text</p>';
const JSON_TEXT = '{\n  "name": "caf\u00e9 \u20b9 \ud83d\ude80",\n  "count": 1.0\n}';
const BINARY = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x80]);

interface Reply {
  status?: number;
  headers?: http.OutgoingHttpHeaders;
  body?: string | Buffer;
}

const JSON_TYPE = { 'content-type': 'application/json' };

const REPLIES: Record<string, Reply> = {
  '/html': { headers: { 'content-type': 'text/html' }, body: HTML },
  '/json': { headers: JSON_TYPE, body: JSON_TEXT },
  '/gzip': { headers: { ...JSON_TYPE, 'content-encoding': 'gzip' }, body: gzipSync(JSON_TEXT) },
  '/binary': { headers: { 'content-type': 'image/png' }, body: BINARY },
  '/empty': { headers: { 'content-type': 'text/plain' }, body: '' },
  '/no-content': { status: 204 },
  '/bom': { headers: JSON_TYPE, body: '\ufeff{"a":1}' },
  '/broken-json': { headers: JSON_TYPE, body: '{"a":' },
  '/error': { status: 500, headers: { 'content-type': 'text/plain' }, body: 'failed' },
};

describe('web tool response size', () => {
  let server: http.Server;
  let base: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const reply = REPLIES[req.url ?? ''];
      res.writeHead(reply.status ?? 200, reply.headers);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      // Without a Content-Length header Node sends the body in chunks, so no reply declares its size.
      if (reply.body) res.write(reply.body);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const bytes = (text: string): number => Buffer.byteLength(text);

  it.each([
    ['HTML, without JSON quotes and escapes', '/html', bytes(HTML)],
    ['JSON, with its original whitespace and multi-byte characters', '/json', bytes(JSON_TEXT)],
    ['a compressed body, after decompression', '/gzip', bytes(JSON_TEXT)],
    ['binary data', '/binary', BINARY.length],
    ['an empty body', '/empty', 0],
    ['a 204 response', '/no-content', 0],
    ['a body that starts with a byte order mark', '/bom', bytes('\ufeff{"a":1}')],
    ['an error response', '/error', bytes('failed')],
  ])('counts the bytes of %s', async (_name, path, expected) => {
    expect((await webTool({ url: base + path })).size).toBe(expected);
  });

  it('counts no bytes for a HEAD request', async () => {
    expect((await webTool({ url: `${base}/html`, method: 'HEAD' })).size).toBe(0);
  });

  it.each([
    ['text as a string', '/html', HTML],
    ['parsed JSON', '/json', JSON.parse(JSON_TEXT)],
    ['parsed JSON from a compressed body', '/gzip', JSON.parse(JSON_TEXT)],
    ['parsed JSON after a byte order mark', '/bom', { a: 1 }],
    ['the original text of invalid JSON', '/broken-json', '{"a":'],
    ['binary data decoded as UTF-8', '/binary', BINARY.toString('utf8')],
    ['an empty string for an empty body', '/empty', ''],
  ])('still returns %s', async (_name, path, expected) => {
    expect((await webTool({ url: base + path })).content).toEqual(expected);
  });

  it('still applies maxSize to the decompressed body', async () => {
    await expect(webTool({ url: `${base}/gzip`, maxSize: 10 })).rejects.toThrow(
      'HTTP request failed'
    );
  });
});
