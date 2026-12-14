import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CertificateManager, connectViaProxy, startForwardProxy, ensureCA } from '../src/index';

describe('HTTPS MITM', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    cleanups.length = 0;
  });

  it('签发域名证书、解密流量并应用改写规则', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jproxy-ca-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));

    const caPaths = await ensureCA(dir);
    const certificateManager = new CertificateManager(caPaths);
    const site = certificateManager.sign('localhost');
    const target = https.createServer({ key: site.key, cert: site.cert }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('https-target');
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetPort = (target.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => target.close(() => resolve())));

    const proxy = await startForwardProxy({
      port: 0,
      mitm: true,
      caDir: dir,
      rules: 'localhost  resBody://mitm-ok'
    });
    cleanups.push(() => proxy.close());

    const caCert = await fs.readFile(caPaths.cert);
    const agent = new https.Agent({ ca: caCert, rejectUnauthorized: true });
    agent.createConnection = ((_options: unknown, callback: (err: Error | null, socket?: tls.TLSSocket) => void) => {
      connectViaProxy(`127.0.0.1:${proxy.listeningPort}`, 'localhost', targetPort)
        .then((socket) => {
          const secure = tls.connect({
            socket,
            ca: caCert,
            servername: 'localhost',
            rejectUnauthorized: true
          });
          secure.once('secureConnect', () => callback(null, secure));
          secure.once('error', (err) => callback(err));
        })
        .catch((err: Error) => callback(err));
    }) as typeof agent.createConnection;

    const body = await new Promise<string>((resolve, reject) => {
      const req = https.request(
        { host: 'localhost', port: targetPort, path: '/', agent, ca: caCert, servername: 'localhost' },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        }
      );
      req.on('error', reject);
      req.end();
    });
    expect(body).toBe('mitm-ok');

    const signAgain = certificateManager.sign('LOCALHOST:443');
    expect(signAgain.cert).toBe(site.cert);
  });
});
