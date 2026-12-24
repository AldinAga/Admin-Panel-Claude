import http from 'node:http';
import type { AddressInfo } from 'node:net';

// Local fakes for specs: a stand-in for admin-api and one for the Telegram API. Real HTTP on port 0.

export interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface FakeReply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface Fake {
  url: string;
  seen: Seen[];
  reply: (fn: (req: Seen) => FakeReply) => void;
  close: () => Promise<void>;
}

export async function startFake(initial: (req: Seen) => FakeReply = () => ({ status: 200, body: {} })): Promise<Fake> {
  let fn = initial;
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const entry: Seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      seen.push(entry);
      const r = fn(entry);
      res.writeHead(r.status, { 'content-type': 'application/json', ...(r.headers ?? {}) });
      res.end(r.body === undefined ? '' : JSON.stringify(r.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    reply: (f) => {
      fn = f;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export const TEST_KEY = 'mk_TestKeyNotReal0123456789abcdef';
export const OTHER_KEY = 'mk_OtherKeyNotReal0123456789abcdef';
