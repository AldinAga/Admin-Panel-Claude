import type { AddressInfo } from 'node:net';
import { ConfirmStore } from './confirm';
import { Dispatcher } from './dispatcher';
import { RunningServer, ServerOptions, createHttpServer } from './server';
import { Fake, OTHER_KEY, TEST_KEY, startFake } from './test-support';

// Session limits, and the order of refusals: whoever may not come in is turned away before the body is read.

const THIRD_KEY = 'mk_ThirdKeyNotReal0123456789abcdef';
const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } };
const HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const THREE_MIB = 'x'.repeat(3 * 1024 * 1024);

let upstream: Fake;
let running: RunningServer[];

beforeEach(async () => {
  upstream = await startFake(() => ({ status: 200, body: {} }));
  running = [];
});

afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  await upstream.close();
});

async function start(extra: Partial<ServerOptions> = {}): Promise<string> {
  const dispatcher = new Dispatcher({ upstreamUrl: upstream.url, store: new ConfirmStore(), notifier: { enabled: false, send: async () => undefined }, log: () => undefined });
  const app = createHttpServer({ dispatcher, log: () => undefined, ...extra });
  running.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', () => resolve()));
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}

const open = (base: string, key: string): Promise<Response> =>
  fetch(`${base}/mcp`, { method: 'POST', headers: { ...HEADERS, authorization: `Bearer ${key}` }, body: JSON.stringify(INIT) });

async function opened(base: string, key: string): Promise<string> {
  const r = await open(base, key);
  expect(r.status).toBe(200);
  await r.body?.cancel();
  return r.headers.get('mcp-session-id')!;
}

describe('session limits', () => {
  it('one key may hold only a few sessions; others and later requests are not affected', async () => {
    const base = await start({ maxSessionsPerKey: 2 });
    const first = await opened(base, TEST_KEY);
    await opened(base, TEST_KEY);
    const refused = await open(base, TEST_KEY);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('60');
    const body = (await refused.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('too_many_sessions_for_key');
    expect(body.error.message).toContain('2 open sessions');
    expect(JSON.stringify(body)).not.toContain(TEST_KEY);
    // Another key has its own room.
    await opened(base, OTHER_KEY);
    // Closing a session frees a place.
    const closed = await fetch(`${base}/mcp`, { method: 'DELETE', headers: { authorization: `Bearer ${TEST_KEY}`, 'mcp-session-id': first } });
    expect(closed.status).toBe(200);
    await opened(base, TEST_KEY);
  });

  it('the global limit still holds across keys', async () => {
    const base = await start({ maxSessions: 2, maxSessionsPerKey: 10 });
    await opened(base, TEST_KEY);
    await opened(base, OTHER_KEY);
    const refused = await open(base, THIRD_KEY);
    expect(refused.status).toBe(503);
  });

  it('a burst of simultaneous initializes cannot overshoot the per-key limit', async () => {
    const base = await start({ maxSessionsPerKey: 3 });
    const results = await Promise.all(Array.from({ length: 8 }, () => open(base, TEST_KEY)));
    await Promise.all(results.map((r) => r.body?.cancel()));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 200)).toHaveLength(3);
    expect(statuses.filter((s) => s === 429)).toHaveLength(5);
  });
});

describe('the key is checked before the body is read', () => {
  it('an unknown key gets 401 even with a body over the size limit (not 413)', async () => {
    const base = await start();
    upstream.reply(() => ({ status: 401, body: { code: 'api_key_invalid', message: 'x' } }));
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...HEADERS, authorization: `Bearer ${TEST_KEY}` }, body: THREE_MIB });
    expect(r.status).toBe(401);
    expect(upstream.seen).toHaveLength(1);
    expect(upstream.seen[0].url).toBe('/admin/v1/dashboard');
  });

  it('an admin-api outage gives 503 before the body is read', async () => {
    const base = await start();
    upstream.reply(() => ({ status: 502 }));
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...HEADERS, authorization: `Bearer ${TEST_KEY}` }, body: THREE_MIB });
    expect(r.status).toBe(503);
  });

  it('a missing key and a session of another key are refused before the body too', async () => {
    const base = await start();
    const noKey = await fetch(`${base}/mcp`, { method: 'POST', headers: HEADERS, body: THREE_MIB });
    expect(noKey.status).toBe(401);
    const sid = await opened(base, TEST_KEY);
    const other = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...HEADERS, authorization: `Bearer ${OTHER_KEY}`, 'mcp-session-id': sid }, body: THREE_MIB });
    expect(other.status).toBe(403);
    const unknown = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...HEADERS, authorization: `Bearer ${TEST_KEY}`, 'mcp-session-id': 'nope' }, body: THREE_MIB });
    expect(unknown.status).toBe(404);
  });

  it('a valid key with an oversized body is still refused with 413', async () => {
    const base = await start();
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...HEADERS, authorization: `Bearer ${TEST_KEY}` }, body: THREE_MIB });
    expect(r.status).toBe(413);
  });
});
