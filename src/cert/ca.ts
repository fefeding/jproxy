/**
 * 本地 CA 与动态站点证书签发。用于 HTTPS MITM：客户端信任本 CA 后，
 * 代理为每个域名签发证书，从而解密、修改、重新加密 HTTPS 流量。
 * @module cert/ca
 */

import forge from 'node-forge';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { DEFAULT_CA_DIR_NAME } from '../core/constants';

export interface CAPaths {
  dir: string;
  key: string;
  cert: string;
}

export interface LeafMaterial {
  key: string;
  cert: string;
  secureContext: tls.SecureContext;
}

export function defaultCADir(): string {
  return path.join(os.homedir(), DEFAULT_CA_DIR_NAME, 'ca');
}

function attributes(commonName: string): forge.pki.CertificateField[] {
  return [
    { name: 'commonName', value: commonName },
    { name: 'organizationName', value: 'jproxy' },
    { name: 'organizationalUnitName', value: 'jproxy MITM' }
  ];
}

/** 去掉主机名端口；IPv6 字面量（含 [::1]:443）不能被 :\d+ 误截断 */
export function normalizeCertHost(hostname: string): string {
  const text = hostname.trim().toLowerCase();
  const bracket = /^\[([^\]]+)\](?::\d+)?$/.exec(text);
  if (bracket) return bracket[1];
  if (net.isIP(text)) return text;
  return text.replace(/:\d+$/, '');
}

/** subjectAltName 条目（forge 扩展参数） */
export interface SanAltName {
  type: number;
  value?: string;
  ip?: string;
}

/** 生成叶子证书的 SAN：DNS 名称 + IP 地址（IPv4 与 IPv6 均使用 type 7） */
export function sanAltNamesForHost(host: string): SanAltName[] {
  return [
    { type: 2, value: host },
    ...(net.isIP(host) ? [{ type: 7, ip: host }] : [])
  ];
}

/** 确保 CA 存在；已存在则直接复用（根证书只能生成一次，否则客户端需要重新安装） */
export async function ensureCA(dir = defaultCADir()): Promise<CAPaths> {
  await fsp.mkdir(dir, { recursive: true });
  const paths: CAPaths = {
    dir,
    key: path.join(dir, 'ca.key.pem'),
    cert: path.join(dir, 'ca.cert.pem')
  };
  if (fs.existsSync(paths.key) && fs.existsSync(paths.cert)) return paths;

  const keys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 24 * 60 * 60 * 1000);
  cert.validity.notAfter = new Date(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000);
  const attrs = attributes('jproxy Root CA');
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, digitalSignature: true, critical: true },
    { name: 'subjectKeyIdentifier' }
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());

  await Promise.all([
    fsp.writeFile(paths.key, forge.pki.privateKeyToPem(keys.privateKey), { mode: 0o600 }),
    fsp.writeFile(paths.cert, forge.pki.certificateToPem(cert), { mode: 0o644 })
  ]);
  return paths;
}

/** 证书管理器：加载 CA，按需为域名签发叶子证书并缓存 TLS SecureContext */
export class CertificateManager {
  private readonly caKey: forge.pki.rsa.PrivateKey;
  private readonly caCert: forge.pki.Certificate;
  private readonly cache = new Map<string, LeafMaterial>();
  private serial = 1;

  constructor(paths: CAPaths) {
    this.caKey = forge.pki.privateKeyFromPem(fs.readFileSync(paths.key, 'utf8')) as forge.pki.rsa.PrivateKey;
    this.caCert = forge.pki.certificateFromPem(fs.readFileSync(paths.cert, 'utf8'));
  }

  static async create(dir = defaultCADir()): Promise<CertificateManager> {
    return new CertificateManager(await ensureCA(dir));
  }

  /** 签发（或复用）域名/ IP 证书。hostname 可带端口，IPv6 会自动识别 */
  sign(hostname: string): LeafMaterial {
    const host = normalizeCertHost(hostname);
    const cached = this.cache.get(host);
    if (cached) return cached;

    const keys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    // forge 会把前导零当十六进制的一部分，生成非法 DER（OpenSSL 报 illegal padding）
    cert.serialNumber = String(this.serial++);
    cert.validity.notBefore = new Date(Date.now() - 24 * 60 * 60 * 1000);
    cert.validity.notAfter = new Date(Date.now() + 2 * 365 * 24 * 60 * 60 * 1000);
    cert.setSubject(attributes(host));
    cert.setIssuer(this.caCert.subject.attributes);
    cert.setExtensions([
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      {
        name: 'subjectAltName',
        altNames: sanAltNamesForHost(host)
      }
    ]);
    cert.sign(this.caKey, forge.md.sha256.create());

    const key = forge.pki.privateKeyToPem(keys.privateKey);
    const certPem = forge.pki.certificateToPem(cert);
    const material: LeafMaterial = {
      key,
      cert: certPem,
      secureContext: tls.createSecureContext({ key, cert: certPem })
    };
    this.cache.set(host, material);
    return material;
  }

  /** 供管理界面展示安装说明 */
  static installHint(paths: CAPaths): string {
    return [
      'macOS:  sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ' + paths.cert,
      'Windows: certutil -addstore -f "ROOT" ' + paths.cert,
      'Linux:   sudo cp ' + paths.cert + ' /usr/local/share/ca-certificates/jproxy.crt && sudo update-ca-certificates',
      `CA 文件：${paths.cert}`
    ].join('\n');
  }
}
