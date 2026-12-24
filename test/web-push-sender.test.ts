import { createServer, type Server } from 'node:http';
import { generateVAPIDKeys } from 'web-push';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWebPushSender } from '../src/adapters/providers/web-push-sender.js';

const keys = generateVAPIDKeys();
const sender = createWebPushSender({
  subject: 'mailto:a@b.test',
  publicKey: keys.publicKey,
  privateKey: keys.privateKey,
});
const device = generateVAPIDKeys();
const target = (port: number, path: string) => ({
  endpoint: `http://127.0.0.1:${String(port)}${path}`,
  p256dh: device.publicKey,
  auth: 'AAAAAAAAAAAAAAAAAAAAAA',
});

let server: Server;
let port = 0;
const seen: { path: string; headers: Record<string, unknown>; length: number }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ path: req.url ?? '', headers: req.headers, length: Buffer.concat(chunks).length });
      const code = Number(req.url?.slice(1)) || 201;
      res.writeHead(code, code === 302 ? { location: '/201' } : {}).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe('createWebPushSender', () => {
  it('posts an encrypted payload signed with VAPID', async () => {
    await expect(sender.send(target(port, '/201'), '{"body":"x"}')).resolves.toBe('sent');
    const request = seen.at(-1);
    expect(request?.headers['content-encoding']).toBe('aes128gcm');
    expect(String(request?.headers['authorization'])).toMatch(/^vapid t=.+, k=.+$/);
    expect(request?.length).toBeGreaterThan(0);
  });

  it.each([404, 410])('answers gone when the push service says %i', async (code) => {
    await expect(sender.send(target(port, `/${String(code)}`), 'x')).resolves.toBe('gone');
  });

  it('throws a short code with no address for any other answer', async () => {
    await expect(sender.send(target(port, '/500'), 'x')).rejects.toThrow(/^push_500$/);
  });

  it('does not follow a redirect of the push service to another address', async () => {
    const before = seen.length;
    await expect(sender.send(target(port, '/302'), 'x')).rejects.toThrow(/^push_failed$/);
    expect(seen.slice(before).map(({ path }) => path)).toEqual(['/302']);
  });

  it('throws push_failed when the push service cannot be reached', async () => {
    await expect(sender.send(target(1, '/x'), 'x')).rejects.toThrow(/^push_failed$/);
  });
});
