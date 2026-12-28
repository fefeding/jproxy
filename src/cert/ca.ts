/**
 * 本地 CA 与动态站点证书签发。用于 HTTPS MITM：客户端信任本 CA 后，
 * 代理为每个域名签发证书，从而解密、修改、重新加密 HTTPS 流量。
 * @module cert/ca
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import forge from 'node-forge';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';
import { DEFAULT_CA_DIR_NAME } from '../core/constants';

const execFileAsync = promisify(execFile);
const EXEC_OPTIONS = { timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true } as const;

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

export interface CaInstallResult {
  ok: boolean;
  platform: NodeJS.Platform;
  certPath: string;
  command: string;
  message: string;
  manual: boolean;
  trusted: boolean;
}

function certSha1(pem: string): string {
  const body = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  return crypto.createHash('sha1').update(Buffer.from(body, 'base64')).digest('hex').toUpperCase();
}

/** 检查当前 CA 是否已被系统（用户级或系统级）信任；用于避免重启后误报「需要重新安装」 */
export async function isCaTrusted(paths: CAPaths, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  let hash: string;
  try {
    hash = certSha1(await fsp.readFile(paths.cert, 'utf8'));
  } catch {
    return false;
  }
  if (platform === 'win32') {
    for (const args of [['-user', '-store', 'ROOT', hash], ['-store', 'ROOT', hash]]) {
      try {
        const { stdout } = await execFileAsync('certutil', args, EXEC_OPTIONS);
        if (stdout.toUpperCase().includes(hash)) return true;
      } catch {
        /* 继续检查系统级存储 */
      }
    }
    return false;
  }
  if (platform === 'darwin') {
    for (const keychain of [
      path.join(os.homedir(), 'Library/Keychains/login.keychain-db'),
      '/Library/Keychains/System.keychain'
    ]) {
      try {
        const { stdout } = await execFileAsync('security', ['find-certificate', '-a', '-Z', '-c', 'jproxy Root CA', keychain], EXEC_OPTIONS);
        if (stdout.toUpperCase().includes(hash)) return true;
      } catch {
        /* 继续检查下一个钥匙串 */
      }
    }
    return false;
  }
  try {
    return certSha1(await fsp.readFile('/usr/local/share/ca-certificates/jproxy.crt', 'utf8')) === hash;
  } catch {
    return false;
  }
}

/** 简单 shell 参数转义，避免 --ca-dir 中的特殊字符破坏复制执行的命令 */
function shellQuote(value: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return `"${value.replace(/%/g, '%%').replace(/"/g, '\\"')}"`;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 当前系统信任 jProxy CA 的命令；Windows/macOS 无需管理员权限 */
export function caInstallCommand(paths: CAPaths, platform: NodeJS.Platform = process.platform): string {
  const cert = shellQuote(paths.cert, platform);
  switch (platform) {
    case 'win32':
      return `certutil -user -addstore -f "ROOT" ${cert}`;
    case 'darwin':
      return `security add-trusted-cert -d -r trustRoot -k ${shellQuote(path.join(os.homedir(), 'Library/Keychains/login.keychain-db'), platform)} ${cert}`;
    default:
      return `sudo cp ${cert} /usr/local/share/ca-certificates/jproxy.crt && sudo update-ca-certificates`;
  }
}

/** 尝试一键信任 CA；不支持静默安装的系统返回明确命令供用户手动执行 */
export async function installCaCert(
  paths: CAPaths,
  platform: NodeJS.Platform = process.platform
): Promise<CaInstallResult> {
  const base = { platform, certPath: paths.cert, command: caInstallCommand(paths, platform) };
  if (platform === 'win32') {
    try {
      await execFileAsync('certutil', ['-user', '-addstore', '-f', 'ROOT', paths.cert], EXEC_OPTIONS);
      return {
        ...base,
        ok: true,
        manual: false,
        trusted: await isCaTrusted(paths, platform),
        message: 'jProxy 根证书已安装到当前用户的受信任根证书颁发机构，请重新发起 HTTPS 请求'
      };
    } catch (err) {
      return {
        ...base,
        ok: false,
        manual: true,
        trusted: await isCaTrusted(paths, platform),
        message: `自动安装失败：${(err as Error).message}。请复制下方命令手动执行。`
      };
    }
  }
  if (platform === 'darwin') {
    try {
      await execFileAsync('security', [
        'add-trusted-cert',
        '-d',
        '-r',
        'trustRoot',
        '-k',
        path.join(os.homedir(), 'Library/Keychains/login.keychain-db'),
        paths.cert
      ], EXEC_OPTIONS);
      return {
        ...base,
        ok: true,
        manual: false,
        trusted: await isCaTrusted(paths, platform),
        message: 'jProxy 根证书已添加到登录钥匙串并设为受信任，请重新发起 HTTPS 请求'
      };
    } catch (err) {
      return {
        ...base,
        ok: false,
        manual: true,
        trusted: await isCaTrusted(paths, platform),
        message: `自动安装失败：${(err as Error).message}。请复制下方命令手动执行。`
      };
    }
  }
  return {
    ...base,
    ok: false,
    manual: true,
    trusted: await isCaTrusted(paths, platform),
    message: 'Linux 需要管理员权限，请复制下方命令在终端执行，或下载证书后手动导入'
  };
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
      `当前系统：${caInstallCommand(paths)}`,
      'macOS（系统级）：sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ' + paths.cert,
      'Windows（系统级）：certutil -addstore -f "ROOT" ' + paths.cert,
      'Linux：sudo cp ' + paths.cert + ' /usr/local/share/ca-certificates/jproxy.crt && sudo update-ca-certificates',
      `CA 文件：${paths.cert}`
    ].join('\n');
  }
}
