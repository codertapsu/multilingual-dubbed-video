/**
 * A request on a kept-alive connection the other side had already closed.
 * Node keeps connections alive by default (19+); while the backend's event
 * loop stalls it cannot see the close, and the next request goes out on the
 * dead socket. Two translation steps failed that way on 2026-11-29, with the
 * engine still up. Real sockets here: the agent's reuse is the whole point.
 */
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { sendJson } from './workerHttp.js';

describe('sendJson on a reused connection', () => {
  let server: http.Server | undefined;
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  /** Answers each request with its number; `drop(n, nthOnSocket)` says which to reset instead. */
  async function serve(drop: (n: number, nthOnSocket: number) => boolean) {
    const seen = { requests: 0, connections: 0 };
    const perSocket = new WeakMap<Socket, number>();
    server = http.createServer((req, res) => {
      const n = ++seen.requests;
      const nth = (perSocket.get(req.socket) ?? 0) + 1;
      perSocket.set(req.socket, nth);
      req.resume();
      req.on('end', () => {
        if (drop(n, nth)) req.socket.destroy();
        else res.end(JSON.stringify({ n }));
      });
    });
    server.on('connection', () => seen.connections++);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`;
    return { url, seen };
  }

  it('sends again, once, on a new connection', async () => {
    const { url, seen } = await serve((_, nthOnSocket) => nthOnSocket === 2);
    const first = await sendJson('POST', url, '{}', new AbortController().signal);
    expect(first).toMatchObject({ ok: true, text: '{"n":1}' });
    const second = await sendJson('POST', url, '{}', new AbortController().signal);
    expect(second).toMatchObject({ ok: true, text: '{"n":3}' });
    expect(seen).toEqual({ requests: 3, connections: 2 });
  });

  it('never sends again when a new connection was reset', async () => {
    const { url, seen } = await serve(() => true);
    await expect(sendJson('POST', url, '{}', new AbortController().signal)).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(seen.requests).toBe(1);
  });

  it('gives up when the new connection is reset too', async () => {
    const { url, seen } = await serve((n) => n >= 2);
    await sendJson('POST', url, '{}', new AbortController().signal);
    await expect(sendJson('POST', url, '{}', new AbortController().signal)).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(seen.requests).toBe(3);
  });
});
