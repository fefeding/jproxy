import { describe, expect, it } from 'vitest';
import zlib from 'node:zlib';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  decodeCaptureBody,
  decodeCaptureBodyAsync
} from '../src/core/capture-body';
import { caInstallCommand, ensureCA, installCaCert, isCaTrusted } from '../src/cert/ca';
import { CaptureStore } from '../src/core/capture-store';
import { ManageServer } from '../src/manage/server';
import { ForwardProxy } from '../src/proxy/forward';
import { isManageRequest } from '../src/cli';
import { formatCode } from '../src/ui/format';
import { detectLanguage, escapeHtml, highlightCode } from '../src/ui/highlight';

describe('decodeCaptureBody / decodeCaptureBodyAsync', () => {
  const text = Buffer.from('{"name":"jProxy","ok":true}');

  it('returns empty text without headers mutation when body is absent', async () => {
    const headers = { 'content-type': 'application/json' };
    expect(decodeCaptureBody(null, headers).text).toBe('');
    expect((await decodeCaptureBodyAsync(undefined, headers)).headers).toEqual(headers);
    expect(decodeCaptureBody(Buffer.alloc(0)).headers).toEqual({});
  });

  it('decompresses gzip, deflate (zlib and raw), br and encoding chains', async () => {
    const cases: Array<[string, Buffer]> = [
      ['gzip', zlib.gzipSync(text)],
      ['x-gzip', zlib.gzipSync(text)],
      ['deflate', zlib.deflateSync(text)],
      ['deflate', zlib.deflateRawSync(text)],
      ['br', zlib.brotliCompressSync(text)],
      ['br, gzip', zlib.gzipSync(zlib.brotliCompressSync(text))]
    ];
    for (const [encoding, body] of cases) {
      const headers = {
        'content-encoding': encoding,
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(body.length)
      };
      for (const decoded of [decodeCaptureBody(body, headers), await decodeCaptureBodyAsync(body, headers)]) {
        expect(decoded.text).toBe(text.toString('utf8'));
        expect(decoded.headers['content-encoding']).toBeUndefined();
        expect(decoded.headers['content-length']).toBe(String(text.length));
        expect(decoded.encoding).toBe(encoding);
        expect(decoded.charset).toBe('utf-8');
        expect(decoded.size).toBe(text.length);
      }
    }
  });

  it('keeps content-encoding when decompression fails or encoding is unknown', async () => {
    const headers = { 'content-encoding': 'gzip, br', 'content-type': 'text/plain' };
    const partial = zlib.gzipSync(Buffer.from('plain text'));
    expect(decodeCaptureBody(partial, headers).headers['content-encoding']).toBe('gzip, br');
    expect((await decodeCaptureBodyAsync(partial, headers)).encoding).toBeUndefined();
    const unknown = { 'content-encoding': 'identity' };
    expect(decodeCaptureBody(text, unknown).headers['content-encoding']).toBe('identity');
  });

  it('does not invent content-length for chunked responses', () => {
    const decoded = decodeCaptureBody(zlib.gzipSync(text), { 'content-encoding': 'gzip' });
    expect(decoded.headers['content-length']).toBeUndefined();
  });

  it('decodes charset from content-type and falls back on invalid charset', () => {
    const latin = Buffer.from('caf\u00e9', 'latin1');
    const decoded = decodeCaptureBody(latin, { 'content-type': 'text/plain; charset="iso-8859-1"' });
    expect(decoded.text).toBe('caf\u00e9');
    expect(decoded.charset).toBe('iso-8859-1');
    const fallback = decodeCaptureBody(text, { 'content-type': 'text/plain; charset=no-such-charset' });
    expect(fallback.charset).toBe('utf-8');
    expect(fallback.text).toBe(text.toString('utf8'));
  });

  it('returns base64 for binary bodies and marks truncation', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2]);
    const headers = { 'content-type': 'image/png' };
    const decoded = decodeCaptureBody(png, headers, 2, 4);
    expect(decoded.isBinary).toBe(true);
    expect(decoded.base64).toBe(png.subarray(0, 4).toString('base64'));
    expect(decoded.truncated).toBe(true);
    expect(decoded.size).toBe(png.length);
    expect((await decodeCaptureBodyAsync(png, headers, 2, 4)).truncated).toBe(true);

    const truncatedText = decodeCaptureBody(Buffer.from('abcdefghij'), { 'content-type': 'text/plain' }, 4);
    expect(truncatedText.text).toBe('abcd');
    expect(truncatedText.truncated).toBe(true);
    expect(truncatedText.text).not.toContain('truncated');
    const nullBytes = decodeCaptureBody(Buffer.from([0, 1, 2, 3]), {});
    expect(nullBytes.isBinary).toBe(true);
  });
});

describe('formatCode', () => {
  it('pretty-prints JSON and leaves invalid JSON untouched', () => {
    expect(formatCode('{"a":1}', 'json')).toBe('{\n  "a": 1\n}');
    expect(formatCode('{bad', 'json')).toBe('{bad');
    expect(formatCode('', 'json')).toBe('');
    expect(formatCode('plain', 'text')).toBe('plain');
  });

  it('indents CSS and JS while skipping strings and comments', () => {
    const css = formatCode('/* c */ body{color:red;background:#fff}', 'css');
    expect(css).toContain('\n  color: red;\n');
    expect(css).toContain('/* c */');
    const js = formatCode('// hi\nconst x=1;for(let i=0;i<2;i++){console.log("a;b");}', 'js');
    expect(js).toContain('// hi');
    expect(js).toContain('"a;b"');
    expect(js).toContain('const x=1;');
  });

  it('indents HTML and keeps pre/script/style content intact', () => {
    const html = formatCode('<!DOCTYPE html><div><p>hi</p><br><script>const a = 1;</script></div>', 'html');
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('\n<div>\n  <p>');
    expect(html).toContain('<br>');
    expect(html).toContain('const a = 1;');
    expect(html).toContain('</script>');
  });
});

describe('highlight', () => {
  it('escapes HTML special characters', () => {
    expect(escapeHtml('<a href="x">&\'</a>')).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
  });

  it('detects language from MIME and content', () => {
    expect(detectLanguage('application/json', '')).toBe('json');
    expect(detectLanguage('application/vnd.api+json', '')).toBe('json');
    expect(detectLanguage('text/css', '')).toBe('css');
    expect(detectLanguage('text/html; charset=utf-8', '')).toBe('html');
    expect(detectLanguage('application/xml', '')).toBe('html');
    expect(detectLanguage('image/svg+xml', '')).toBe('html');
    expect(detectLanguage('application/javascript', '')).toBe('js');
    expect(detectLanguage('', '  {"a":1}')).toBe('json');
    expect(detectLanguage('', '  [1,2]')).toBe('json');
    expect(detectLanguage('', '<div/>')).toBe('html');
    expect(detectLanguage('', 'just text')).toBe('text');
  });

  it('highlights JSON/CSS/HTML/JS safely', () => {
    expect(highlightCode('{"a":true,"n":1}', 'json')).toContain('hl-key');
    expect(highlightCode('/* c */ a { color: #fff; width: 10px; }', 'css')).toContain('hl-comment');
    expect(highlightCode('<!-- c --><div class="x">a</div>', 'html')).toContain('hl-tag');
    expect(highlightCode('// c\nconst x = 1;', 'js')).toContain('hl-keyword');
    expect(highlightCode('<script>alert(1)</script>', 'text')).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});

describe('CA trust helpers', () => {
  it('builds platform-specific install commands with quoted paths', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jproxy-ca-test-'));
    const paths = await ensureCA(dir);
    try {
      expect(caInstallCommand(paths, 'win32')).toContain('certutil -user -addstore -f "ROOT"');
      expect(caInstallCommand(paths, 'darwin')).toContain('security add-trusted-cert');
      expect(caInstallCommand(paths, 'linux')).toContain('update-ca-certificates');
      expect(await isCaTrusted(paths, 'linux')).toBe(false);
      expect(await isCaTrusted({ ...paths, cert: path.join(dir, 'missing.pem') }, 'linux')).toBe(false);
      const manual = await installCaCert(paths, 'linux');
      expect(manual.ok).toBe(false);
      expect(manual.manual).toBe(true);
      expect(manual.command).toContain('update-ca-certificates');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('management token & loopback Host guard', () => {
  it('requires local token and loopback Host for management APIs', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jproxy-manage-test-'));
    const token = 'test-token-123';
    const captures = new CaptureStore();
    const proxy = new ForwardProxy({ port: 0, host: '127.0.0.1', caDir: path.join(dir, 'ca'), mitm: false });
    await proxy.init();
    const manage = new ManageServer({
      port: 0,
      host: '127.0.0.1',
      caDir: path.join(dir, 'ca'),
      requireToken: true,
      manageToken: token,
      engine: proxy.engine,
      captures,
      actions: { setMitm: async (enabled) => proxy.setMitm(enabled), getMitm: () => proxy.isMitmEnabled }
    });
    const server = http.createServer();
    let port = 0;
    const sockets = proxy.attach(server, (req, res) => void manage.handle(req, res), (req) => isManageRequest(req, port));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
    proxy.setListeningPort(port);
    manage.setListeningPort(port);
    const request = (route: string, options: http.RequestOptions = {}): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const { body: payload, ...requestOptions } = options as http.RequestOptions & { body?: string };
        const req = http.request({ host: '127.0.0.1', port, path: route, ...requestOptions }, (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => resolve({ status: res.statusCode || 0, body }));
        });
        req.on('error', reject);
        req.end(payload);
      });
    try {
      expect((await request('/api/status')).status).toBe(200);
      expect((await request('/api/captures')).status).toBe(403);
      expect((await request('/api/captures', { headers: { host: 'evil.example', 'x-jproxy-token': token } })).status).toBe(403);
      expect((await request('/api/captures', { headers: { 'x-jproxy-token': token } })).status).toBe(200);
      expect((await request('/api/mitm', { method: 'POST', body: '{"enabled":true}' })).status).toBe(403);
      const enabled = await request('/api/mitm', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-jproxy-token': token },
        body: '{"enabled":true}'
      });
      expect(enabled.status).toBe(200);
      expect(JSON.parse(enabled.body).mitm).toBe(true);
      expect(JSON.parse((await request('/api/status')).body).mitm).toBe(true);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await manage.close();
      await proxy.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
