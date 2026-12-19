import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { startSocks5 } from '../src/index';

function readBytes(socket: net.Socket, size: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      received += chunk.length;
      if (received >= size) {
        socket.off('data', onData);
        const all = Buffer.concat(chunks);
        if (all.length > size) socket.unshift(all.subarray(size));
        resolve(all.subarray(0, size));
      }
    };
    socket.on('data', onData);
    socket.once('error', reject);
  });
}

describe('SOCKS5', () => {
  it('无认证 CONNECT 转发 TCP 流量', async () => {
    const target = http.createServer((_req, res) => res.end('socks-ok'));
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetPort = (target.address() as AddressInfo).port;
    const socks = await startSocks5({ port: 0 });
    try {
      const socket = net.connect(socks.listeningPort, '127.0.0.1');
      await new Promise<void>((resolve) => socket.once('connect', resolve));

      socket.write(Buffer.from([0x05, 0x01, 0x00]));
      expect((await readBytes(socket, 2))[1]).toBe(0x00);

      socket.write(
        Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, targetPort >> 8, targetPort & 0xff])
      );
      expect((await readBytes(socket, 10))[1]).toBe(0x00);

      socket.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
      const response = await new Promise<string>((resolve, reject) => {
        let data = '';
        socket.on('data', (chunk: Buffer) => {
          data += chunk.toString();
          if (data.includes('socks-ok')) {
            socket.destroy();
            resolve(data);
          }
        });
        socket.once('error', reject);
      });
      expect(response).toContain('socks-ok');
    } finally {
      await socks.close();
      await new Promise<void>((resolve) => target.close(() => resolve()));
    }
  });
});

describe('SOCKS5 IPv6', () => {
  it('ATYP=0x04 时正确解析 IPv6 地址（::1）', async () => {
    const target = http.createServer((_req, res) => res.end('socks6-ok'));
    await new Promise<void>((resolve, reject) => {
      target.once('error', reject);
      target.listen(0, '::1', resolve);
    });
    const targetPort = (target.address() as AddressInfo).port;
    const socks = await startSocks5({ port: 0 });
    try {
      const socket = net.connect(socks.listeningPort, '127.0.0.1');
      await new Promise<void>((resolve) => socket.once('connect', resolve));

      socket.write(Buffer.from([0x05, 0x01, 0x00]));
      expect((await readBytes(socket, 2))[1]).toBe(0x00);

      // ::1 = 15 个 0 字节 + 0x0001
      const addr = Buffer.alloc(16);
      addr[15] = 1;
      socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x04]), addr, Buffer.from([targetPort >> 8, targetPort & 0xff])]));
      expect((await readBytes(socket, 10))[1]).toBe(0x00);

      socket.write('GET / HTTP/1.1\r\nHost: [::1]\r\nConnection: close\r\n\r\n');
      const response = await new Promise<string>((resolve, reject) => {
        let data = '';
        socket.on('data', (chunk: Buffer) => {
          data += chunk.toString();
          if (data.includes('socks6-ok')) {
            socket.destroy();
            resolve(data);
          }
        });
        socket.once('error', reject);
      });
      expect(response).toContain('socks6-ok');
    } finally {
      await socks.close();
      await new Promise<void>((resolve) => target.close(() => resolve()));
    }
  });
});

describe('SOCKS5 规则目标与超时', () => {
  it('CONNECT 使用规则 target:// 重写后的目标建连', async () => {
    const target = http.createServer((_req, res) => res.end('rewritten-ok'));
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetPort = (target.address() as AddressInfo).port;
    const socks = await startSocks5({ port: 0, rules: `* target://127.0.0.1:${targetPort}` });
    try {
      const socket = net.connect(socks.listeningPort, '127.0.0.1');
      await new Promise<void>((resolve) => socket.once('connect', resolve));
      socket.write(Buffer.from([0x05, 0x01, 0x00]));
      expect((await readBytes(socket, 2))[1]).toBe(0x00);
      // 客户端声明的目标不可达；规则必须把连接改写到上面的 target
      socket.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0, 1]));
      expect((await readBytes(socket, 10))[1]).toBe(0x00);
      socket.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
      const response = await new Promise<string>((resolve, reject) => {
        let data = '';
        const timer = setTimeout(() => reject(new Error('rewritten target timeout')), 2000);
        socket.on('data', (chunk: Buffer) => {
          data += chunk.toString();
          if (data.includes('rewritten-ok')) {
            clearTimeout(timer);
            resolve(data);
          }
        });
        socket.once('error', reject);
      });
      expect(response).toContain('rewritten-ok');
      socket.destroy();
    } finally {
      await socks.close();
      await new Promise<void>((resolve) => target.close(() => resolve()));
    }
  });
});

describe('SOCKS5 建连超时', () => {
  it('上游迟迟不完成 TCP 连接时返回失败响应而不挂住', async () => {
    const socks = await startSocks5({ port: 0, connectTimeout: 100 });
    try {
      const socket = net.connect(socks.listeningPort, '127.0.0.1');
      await new Promise<void>((resolve) => socket.once('connect', resolve));
      socket.write(Buffer.from([0x05, 0x01, 0x00]));
      expect((await readBytes(socket, 2))[1]).toBe(0x00);

      // 模拟上游 TCP 连接永不完成；不应依赖真实网络不可达的报错时机
      const spy = vi.spyOn(net, 'connect').mockImplementation((() => new net.Socket()) as typeof net.connect);
      try {
        socket.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0, 9]));
        const reply = await Promise.race([
          readBytes(socket, 10),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('CONNECT timeout did not reply')), 2000))
        ]);
        expect(reply[1]).toBe(0x05);
      } finally {
        spy.mockRestore();
      }
      socket.destroy();
    } finally {
      await socks.close();
    }
  });
});
