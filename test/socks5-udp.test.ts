import dgram from 'node:dgram';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import type { RemoteInfo } from 'node:dgram';
import { afterEach, describe, expect, it } from 'vitest';
import { startSocks5 } from '../src/index';
import type { RequestContext } from '../src/index';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      /* 清理失败不影响断言 */
    }
  }
});

function portBuffer(port: number): Buffer {
  const buf = Buffer.alloc(2);
  buf.writeUInt16BE(port, 0);
  return buf;
}

const pendingReads = new WeakMap<Socket, Buffer>();

function readBytes(socket: Socket, size: number): Promise<Buffer> {
  let buffer = pendingReads.get(socket) ?? Buffer.alloc(0);
  if (buffer.length >= size) {
    pendingReads.set(socket, buffer.subarray(size));
    return Promise.resolve(buffer.subarray(0, size));
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < size) return;
      cleanup();
      pendingReads.set(socket, buffer.subarray(size));
      resolve(buffer.subarray(0, size));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('socket closed during read'));
    };
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

async function connect(port: number, host = '127.0.0.1'): Promise<Socket> {
  const socket = net.connect(port, host);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  return socket;
}

/** 完成 SOCKS5 问候与方法选择；auth 提供时完成用户名/密码子协商 */
async function handshake(socket: Socket, auth?: { username: string; password: string }): Promise<void> {
  const methods = auth ? [0x00, 0x02] : [0x00];
  socket.write(Buffer.from([0x05, methods.length, ...methods]));
  const selected = (await readBytes(socket, 2))[1];
  expect(selected).toBe(auth ? 0x02 : 0x00);
  if (auth) {
    const user = Buffer.from(auth.username, 'utf8');
    const pass = Buffer.from(auth.password, 'utf8');
    socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
    expect(await readBytes(socket, 2)).toEqual(Buffer.from([0x01, 0x00]));
  }
}

interface AssociateResult {
  atyp: number;
  address: Buffer;
  host: string;
  port: number;
}

/** 发送 UDP ASSOCIATE 请求并解析回复（回复 ATYP 可能与请求不同） */
async function associate(socket: Socket, atyp: number, addrBuf: Buffer, port: number): Promise<AssociateResult> {
  socket.write(Buffer.concat([Buffer.from([0x05, 0x03, 0x00, atyp]), addrBuf, portBuffer(port)]));
  const head = await readBytes(socket, 4);
  expect(head[0]).toBe(0x05);
  expect(head[1]).toBe(0x00);
  const replyAtyp = head[3];
  let address: Buffer;
  if (replyAtyp === 0x01) {
    address = await readBytes(socket, 4);
  } else if (replyAtyp === 0x04) {
    address = await readBytes(socket, 16);
  } else if (replyAtyp === 0x03) {
    const len = (await readBytes(socket, 1))[0];
    address = await readBytes(socket, len);
  } else {
    throw new Error(`unexpected ATYP ${replyAtyp}`);
  }
  const portBuf = await readBytes(socket, 2);
  const host = replyAtyp === 0x01
    ? Array.from(address).join('.')
    : replyAtyp === 0x04
      ? Array.from({ length: 8 }, (_, i) => address.readUInt16BE(i * 2).toString(16)).join(':')
      : address.toString('utf8');
  return { atyp: replyAtyp, address, host, port: portBuf.readUInt16BE(0) };
}

/** 构造 SOCKS5 UDP 请求帧 */
function udpFrame(host: string, port: number, data: Buffer, frag = 0): Buffer {
  let atyp: number;
  let addr: Buffer;
  if (net.isIP(host) === 4) {
    atyp = 0x01;
    addr = Buffer.from(host.split('.').map(Number));
  } else if (net.isIP(host) === 6) {
    atyp = 0x04;
    addr = Buffer.alloc(16);
    // 测试只使用 ::1
    addr[15] = 1;
  } else {
    atyp = 0x03;
    const domain = Buffer.from(host, 'utf8');
    addr = Buffer.concat([Buffer.from([domain.length]), domain]);
  }
  return Buffer.concat([Buffer.from([0x00, 0x00, frag, atyp]), addr, portBuffer(port), data]);
}

/** 解析 SOCKS5 UDP 回包帧 */
function parseUdpReply(packet: Buffer): { host: string; port: number; data: Buffer } {
  if (packet.length < 5 || packet[0] !== 0 || packet[1] !== 0 || packet[2] !== 0) {
    throw new Error('invalid UDP reply header');
  }
  const atyp = packet[3];
  let offset = 4;
  let host: string;
  if (atyp === 0x01) {
    host = Array.from(packet.subarray(4, 8)).join('.');
    offset = 8;
  } else if (atyp === 0x03) {
    const len = packet[4];
    host = packet.subarray(5, 5 + len).toString('utf8');
    offset = 5 + len;
  } else if (atyp === 0x04) {
    host = Array.from({ length: 8 }, (_, i) => packet.readUInt16BE(4 + i * 2).toString(16)).join(':');
    offset = 20;
  } else {
    throw new Error('invalid reply ATYP');
  }
  return { host, port: packet.readUInt16BE(offset), data: packet.subarray(offset + 2) };
}

interface EchoServer {
  socket: dgram.Socket;
  port: number;
  received: string[];
}

async function startUdpEcho(host = '127.0.0.1', family: 'udp4' | 'udp6' = 'udp4'): Promise<EchoServer> {
  const socket = dgram.createSocket(family);
  const received: string[] = [];
  socket.on('message', (msg: Buffer, rinfo: RemoteInfo) => {
    received.push(msg.toString());
    socket.send(msg, rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, host, resolve);
  });
  const port = (socket.address() as AddressInfo).port;
  cleanups.push(() => new Promise<void>((resolve) => socket.close(() => resolve())));
  return { socket, port, received };
}

describe('SOCKS5 UDP ASSOCIATE', () => {
  it('握手回复与 IPv4 echo 往返', async () => {
    const echo = await startUdpEcho();
    const socks = await startSocks5({ port: 0 });
    cleanups.push(() => socks.close());

    const control = await connect(socks.listeningPort);
    cleanups.push(() => control.destroy());
    await handshake(control);

    const result = await associate(control, 0x01, Buffer.from([0, 0, 0, 0]), 0);
    expect(result.atyp).toBe(0x01);
    expect(result.host).toBe('127.0.0.1');
    expect(result.port).toBeGreaterThan(0);

    const client = dgram.createSocket('udp4');
    cleanups.push(() => new Promise<void>((resolve) => client.close(() => resolve())));
    const payload = Buffer.from('hello-udp');
    const reply = await new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('UDP echo timeout')), 3000);
      client.once('message', (msg: Buffer) => {
        clearTimeout(timer);
        resolve(msg);
      });
      client.send(udpFrame('127.0.0.1', echo.port, payload), result.port, '127.0.0.1');
    });
    const parsed = parseUdpReply(reply);
    expect(parsed.data.toString()).toBe('hello-udp');
    expect(parsed.port).toBe(echo.port);
    expect(echo.received).toContain('hello-udp');
  });

  it('拒绝来自不同 UDP 端口的数据报（锁定首个合法来源）', async () => {
    const echo = await startUdpEcho();
    const socks = await startSocks5({ port: 0 });
    cleanups.push(() => socks.close());

    const control = await connect(socks.listeningPort);
    cleanups.push(() => control.destroy());
    await handshake(control);
    const result = await associate(control, 0x01, Buffer.from([0, 0, 0, 0]), 0);

    const legitimate = dgram.createSocket('udp4');
    cleanups.push(() => new Promise<void>((resolve) => legitimate.close(() => resolve())));
    await new Promise<void>((resolve) => legitimate.bind(0, '127.0.0.1', resolve));

    // 先发一个合法数据报，锁定客户端 UDP 端口
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('legit echo timeout')), 3000);
      legitimate.once('message', () => {
        clearTimeout(timer);
        resolve();
      });
      legitimate.send(udpFrame('127.0.0.1', echo.port, Buffer.from('legit')), result.port, '127.0.0.1');
    });

    // 另一个端口发送的数据报应被丢弃
    const outsider = dgram.createSocket('udp4');
    cleanups.push(() => new Promise<void>((resolve) => outsider.close(() => resolve())));
    await new Promise<void>((resolve) => outsider.bind(0, '127.0.0.1', resolve));
    outsider.send(udpFrame('127.0.0.1', echo.port, Buffer.from('intruder')), result.port, '127.0.0.1');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(echo.received).not.toContain('intruder');
  });

  it('支持域名目标（ATYP=0x03）', async () => {
    const echo = await startUdpEcho();
    const socks = await startSocks5({ port: 0 });
    cleanups.push(() => socks.close());

    const control = await connect(socks.listeningPort);
    cleanups.push(() => control.destroy());
    await handshake(control);
    const result = await associate(control, 0x01, Buffer.from([0, 0, 0, 0]), 0);

    const client = dgram.createSocket('udp4');
    cleanups.push(() => new Promise<void>((resolve) => client.close(() => resolve())));
    const reply = await new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('domain UDP timeout')), 3000);
      client.once('message', (msg: Buffer) => {
        clearTimeout(timer);
        resolve(msg);
      });
      client.send(udpFrame('localhost', echo.port, Buffer.from('domain-ok')), result.port, '127.0.0.1');
    });
    expect(parseUdpReply(reply).data.toString()).toBe('domain-ok');
    expect(echo.received).toContain('domain-ok');
  });

  it('支持 IPv6 目标（ATYP=0x04）', async (ctx) => {
    // IPv6 回显服务无法绑定时（平台/容器禁用 IPv6）跳过
    let echo: EchoServer;
    try {
      echo = await startUdpEcho('::1', 'udp6');
    } catch (err) {
      ctx.skip(`IPv6 loopback unavailable: ${(err as Error).message}`);
      return;
    }

    const socks = await startSocks5({ port: 0 });
    cleanups.push(() => socks.close());
    const control = await connect(socks.listeningPort);
    cleanups.push(() => control.destroy());
    await handshake(control);
    const result = await associate(control, 0x01, Buffer.from([0, 0, 0, 0]), 0);

    const client = dgram.createSocket('udp4');
    cleanups.push(() => new Promise<void>((resolve) => client.close(() => resolve())));
    const reply = await new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('IPv6 UDP timeout')), 3000);
      client.once('message', (msg: Buffer) => {
        clearTimeout(timer);
        resolve(msg);
      });
      client.send(udpFrame('::1', echo.port, Buffer.from('v6-ok')), result.port, '127.0.0.1');
    });
    const parsed = parseUdpReply(reply);
    expect(parsed.data.toString()).toBe('v6-ok');
    expect(echo.received).toContain('v6-ok');
  });

  it('FRAG != 0 的数据报被丢弃', async () => {
    const echo = await startUdpEcho();
    const socks = await startSocks5({ port: 0 });
    cleanups.push(() => socks.close());

    const control = await connect(socks.listeningPort);
    cleanups.push(() => control.destroy());
    await handshake(control);
    const result = await associate(control, 0x01, Buffer.from([0, 0, 0, 0]), 0);

    const client = dgram.createSocket('udp4');
    cleanups.push(() => new Promise<void>((resolve) => client.close(() => resolve())));
    client.send(udpFrame('127.0.0.1', echo.port, Buffer.from('fragmented'), 1), result.port, '127.0.0.1');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(echo.received).not.toContain('fragmented');
  });

  it('传输控制连接关闭后 UDP 中继停止转发', async () => {
    const echo = await startUdpEcho();
    const socks = await startSocks5({ port: 0 });
    cleanups.push(() => socks.close());

    const control = await connect(socks.listeningPort);
    await handshake(control);
    const result = await associate(control, 0x01, Buffer.from([0, 0, 0, 0]), 0);

    const client = dgram.createSocket('udp4');
    cleanups.push(() => new Promise<void>((resolve) => client.close(() => resolve())));
    // 先确认中继可用
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('echo timeout')), 3000);
      client.once('message', () => {
        clearTimeout(timer);
        resolve();
      });
      client.send(udpFrame('127.0.0.1', echo.port, Buffer.from('before-close')), result.port, '127.0.0.1');
    });
    control.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));

    client.send(udpFrame('127.0.0.1', echo.port, Buffer.from('after-close')), result.port, '127.0.0.1');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(echo.received).not.toContain('after-close');
  });

  it('配置认证时 UDP 握手也必须通过认证', async () => {
    const auth = { username: 'user', password: 'pass' };
    const socks = await startSocks5({ port: 0, auth });
    cleanups.push(() => socks.close());

    // 只提供 0x00 的客户端被拒绝
    const bad = await connect(socks.listeningPort);
    cleanups.push(() => bad.destroy());
    bad.write(Buffer.from([0x05, 0x01, 0x00]));
    expect((await readBytes(bad, 2))[1]).toBe(0xff);

    // 通过认证后可以建立 UDP ASSOCIATE
    const echo = await startUdpEcho();
    const good = await connect(socks.listeningPort);
    cleanups.push(() => good.destroy());
    await handshake(good, auth);
    const result = await associate(good, 0x01, Buffer.from([0, 0, 0, 0]), 0);
    expect(result.port).toBeGreaterThan(0);

    const client = dgram.createSocket('udp4');
    cleanups.push(() => new Promise<void>((resolve) => client.close(() => resolve())));
    const reply = await new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('auth UDP timeout')), 3000);
      client.once('message', (msg: Buffer) => {
        clearTimeout(timer);
        resolve(msg);
      });
      client.send(udpFrame('127.0.0.1', echo.port, Buffer.from('auth-udp')), result.port, '127.0.0.1');
    });
    expect(parseUdpReply(reply).data.toString()).toBe('auth-udp');
  });
});

describe('SOCKS5 规则与抓包', () => {
  it('CONNECT 触发规则匹配与 onCapture', async () => {
    const target = http.createServer((_req, res) => res.end('socks-rule-ok'));
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetPort = (target.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => target.close(() => resolve())));

    const captures: RequestContext[] = [];
    const socks = await startSocks5({
      port: 0,
      rules: '* log://socks-connect',
      onCapture: (ctx) => captures.push(ctx)
    });
    cleanups.push(() => socks.close());

    const control = await connect(socks.listeningPort);
    cleanups.push(() => control.destroy());
    await handshake(control);
    control.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, targetPort >> 8, targetPort & 0xff]));
    expect((await readBytes(control, 10))[1]).toBe(0x00);

    const response = await new Promise<string>((resolve, reject) => {
      let data = '';
      const timer = setTimeout(() => reject(new Error('CONNECT timeout')), 3000);
      control.on('data', (chunk: Buffer) => {
        data += chunk.toString();
        if (data.includes('socks-rule-ok')) {
          clearTimeout(timer);
          resolve(data);
        }
      });
      control.once('error', reject);
      control.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
    });
    expect(response).toContain('socks-rule-ok');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(captures.length).toBe(1);
    expect(captures[0].method).toBe('CONNECT');
    expect(captures[0].matchedRules.length).toBeGreaterThan(0);
    expect(captures[0].error).toBeUndefined();
    expect(captures[0].endedAt).toBeDefined();
  });

  it('UDP 数据报触发规则匹配与 onCapture', async () => {
    const echo = await startUdpEcho();
    const captures: RequestContext[] = [];
    const socks = await startSocks5({
      port: 0,
      rules: '* log://socks-udp',
      onCapture: (ctx) => captures.push(ctx)
    });
    cleanups.push(() => socks.close());

    const control = await connect(socks.listeningPort);
    cleanups.push(() => control.destroy());
    await handshake(control);
    const result = await associate(control, 0x01, Buffer.from([0, 0, 0, 0]), 0);

    const client = dgram.createSocket('udp4');
    cleanups.push(() => new Promise<void>((resolve) => client.close(() => resolve())));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('UDP capture timeout')), 3000);
      client.once('message', () => {
        clearTimeout(timer);
        resolve();
      });
      client.send(udpFrame('127.0.0.1', echo.port, Buffer.from('capture-me')), result.port, '127.0.0.1');
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(captures.length).toBe(1);
    expect(captures[0].method).toBe('UDP');
    expect(captures[0].matchedRules.length).toBeGreaterThan(0);
    expect(captures[0].reqBody?.toString()).toBe('capture-me');
    expect(captures[0].targetPort).toBe(echo.port);
    expect(captures[0].error).toBeUndefined();
    expect(captures[0].endedAt).toBeDefined();
  });
});
