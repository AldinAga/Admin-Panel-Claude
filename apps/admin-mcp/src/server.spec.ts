import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { ConfirmStore } from './confirm';
import { Dispatcher } from './dispatcher';
import { RunningServer, createHttpServer, urlCarriesKey } from './server';
import { Fake, OTHER_KEY, TEST_KEY, startFake } from './test-support';
import { TOOLS } from './tools';

const PLAN = '0b7e6a3c-1111-4222-8333-444455556666';
const PRODUCT = '0b7e6a3c-2222-4222-8333-444455556666';

let upstream: Fake;
let app: RunningServer;
let base: string;
let logs: string[];
let notices: string[];
let clients: Client[];

const OK = (req: { method: string }) =>
  req.method === 'GET' ? { status: 200, body: { id: PLAN, priceMinor: 100, items: [], nextCursor: null } } : { status: 200, body: { id: PLAN, priceMinor: 200 } };

beforeAll(async () => {
  upstream = await startFake(OK);
  logs = [];
  notices = [];
  const dispatcher = new Dispatcher({
    upstreamUrl: upstream.url,
    store: new ConfirmStore(),
    notifier: { enabled: true, send: async (t) => void notices.push(t) },
    log: (l) => void logs.push(l),
  });
  app = createHttpServer({ dispatcher, log: (l) => void logs.push(l) });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  clients = [];
  upstream.seen.length = 0;
  notices.length = 0;
});

afterEach(async () => {
  await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
});

afterAll(async () => {
  await app.close();
  await upstream.close();
});

type Answer = 'accept' | 'decline';

async function connect(key: string, elicit?: { answer: Answer; messages: string[] }): Promise<Client> {
  const client = new Client({ name: 'spec', version: '1.0.0' }, { capabilities: elicit ? { elicitation: { form: {} } } : {} });
  if (elicit) {
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      elicit.messages.push(String(req.params.message));
      return elicit.answer === 'accept' ? { action: 'accept' as const, content: { confirm: true } } : { action: 'decline' as const };
    });
  }
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } });
  await client.connect(transport);
  clients.push(client);
  return client;
}

type ToolOut = { isError?: boolean; content: Array<{ text: string }> };
const call = async (c: Client, name: string, args: Record<string, unknown>): Promise<ToolOut> => (await c.callTool({ name, arguments: args })) as unknown as ToolOut;
const textOf = (r: ToolOut): string => r.content[0]?.text ?? '';

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } };
const HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

describe('access', () => {
  it('answers /health without a key', async () => {
    const r = await fetch(`${base}/health`);
    expect(r.status).toBe(200);
  });

  it('refuses /mcp without a key with 401', async () => {
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: HEADERS, body: JSON.stringify(INIT) });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toBe('Bearer');
  });

  it('refuses anything that is not an mk_ key, such as an operator session token', async () => {
    const session = 'A'.repeat(43);
    for (const auth of [`Bearer ${session}`, 'Basic abc', 'Bearer mk_short', `Bearer`]) {
      const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...HEADERS, authorization: auth }, body: JSON.stringify(INIT) });
      expect({ auth, status: r.status }).toEqual({ auth, status: 401 });
    }
  });

  it('refuses a key in the URL and never echoes it', async () => {
    for (const url of [`/mcp?api_key=${TEST_KEY}`, `/mcp?token=whatever`, `/mcp/${TEST_KEY}`, `/mcp?x=${encodeURIComponent(TEST_KEY)}`]) {
      const r = await fetch(`${base}${url}`, { method: 'POST', headers: { ...HEADERS, authorization: `Bearer ${TEST_KEY}` }, body: JSON.stringify(INIT) });
      const body = await r.text();
      expect({ url: url.replace(TEST_KEY, 'KEY'), status: r.status }).toEqual({ url: url.replace(TEST_KEY, 'KEY'), status: 400 });
      expect(body).not.toContain(TEST_KEY);
    }
    expect(logs.join('\n')).not.toContain(TEST_KEY);
    expect(urlCarriesKey('/mcp')).toBe(false);
  });

  it('refuses to open a session for a key admin-api does not know, and says so when admin-api is down', async () => {
    const was = upstream.seen.length;
    upstream.reply(() => ({ status: 401, body: { code: 'session_invalid', message: 'x' } }));
    const bad = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...HEADERS, authorization: `Bearer ${OTHER_KEY}` }, body: JSON.stringify(INIT) });
    expect(bad.status).toBe(401);
    expect(bad.headers.get('mcp-session-id')).toBeNull();
    upstream.reply(() => ({ status: 502 }));
    const down = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...HEADERS, authorization: `Bearer ${OTHER_KEY}` }, body: JSON.stringify(INIT) });
    expect(down.status).toBe(503);
    expect(upstream.seen.length).toBe(was + 2);
    upstream.reply(OK);
  });

  it('only serves /mcp and /health', async () => {
    const r = await fetch(`${base}/admin/v1/clients`, { headers: { authorization: `Bearer ${TEST_KEY}` } });
    expect(r.status).toBe(404);
  });

  it('ties a session to the key that opened it', async () => {
    const init = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...HEADERS, authorization: `Bearer ${TEST_KEY}` }, body: JSON.stringify(INIT) });
    expect(init.status).toBe(200);
    const sid = init.headers.get('mcp-session-id')!;
    expect(sid).toBeTruthy();
    await init.body?.cancel();
    const call = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
    const other = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...HEADERS, authorization: `Bearer ${OTHER_KEY}`, 'mcp-session-id': sid }, body: JSON.stringify(call) });
    expect(other.status).toBe(403);
    const unknown = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...HEADERS, authorization: `Bearer ${TEST_KEY}`, 'mcp-session-id': 'nope' }, body: JSON.stringify(call) });
    expect(unknown.status).toBe(404);
    const noSession = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...HEADERS, authorization: `Bearer ${TEST_KEY}` }, body: JSON.stringify(call) });
    expect(noSession.status).toBe(400);
  });
});

describe('over the MCP protocol', () => {
  it('lists every tool with a title and exactly one of readOnlyHint or destructiveHint', async () => {
    const c = await connect(TEST_KEY);
    const { tools } = await c.listTools();
    expect(tools).toHaveLength(TOOLS.length);
    for (const t of tools) {
      const a: { readOnlyHint?: boolean; destructiveHint?: boolean } = t.annotations ?? {};
      const hints = [a.readOnlyHint, a.destructiveHint].filter((h) => h === true);
      expect({ name: t.name, title: Boolean(t.title), hints: hints.length }).toEqual({ name: t.name, title: true, hints: 1 });
    }
    expect(tools.some((t) => /api[_-]?key/i.test(t.name))).toBe(false);
  });

  it('runs a read tool at once with the caller\'s key', async () => {
    const c = await connect(TEST_KEY);
    const r = await call(c, 'list_clients', {});
    expect(r.isError).toBeFalsy();
    const reads = upstream.seen.filter((s) => s.url.startsWith('/admin/v1/clients'));
    expect(reads).toHaveLength(1);
    expect(reads[0].headers.authorization).toBe(`Bearer ${TEST_KEY}`);
  });

  it('a client without forms gets a preview and a token, and the token executes once', async () => {
    const c = await connect(TEST_KEY);
    const args = { productId: PRODUCT, id: PLAN, priceMinor: 200 };
    const first = await call(c, 'update_plan', args);
    const out = JSON.parse(textOf(first)) as { status: string; confirm_token: string };
    expect(out.status).toBe('confirmation_required');
    expect(upstream.seen.some((s) => s.method === 'PATCH')).toBe(false);
    const second = await call(c, 'update_plan', { ...args, confirm_token: out.confirm_token });
    expect(second.isError).toBeFalsy();
    expect(upstream.seen.filter((s) => s.method === 'PATCH')).toHaveLength(1);
    expect(notices).toHaveLength(1);
    const replay = await call(c, 'update_plan', { ...args, confirm_token: out.confirm_token });
    expect(replay.isError).toBe(true);
    expect(upstream.seen.filter((s) => s.method === 'PATCH')).toHaveLength(1);
  });

  it('a client with forms is asked, and accepting executes without a token', async () => {
    const seen = { answer: 'accept' as Answer, messages: [] as string[] };
    const c = await connect(TEST_KEY, seen);
    const r = await call(c, 'update_plan', { productId: PRODUCT, id: PLAN, priceMinor: 200 });
    expect(r.isError).toBeFalsy();
    expect(seen.messages).toHaveLength(1);
    expect(seen.messages[0]).toContain('priceMinor');
    expect(upstream.seen.filter((s) => s.method === 'PATCH')).toHaveLength(1);
    expect(textOf(r)).not.toContain('confirm_token');
  });

  it('declining the form changes nothing', async () => {
    const seen = { answer: 'decline' as Answer, messages: [] as string[] };
    const c = await connect(TEST_KEY, seen);
    const r = await call(c, 'update_plan', { productId: PRODUCT, id: PLAN, priceMinor: 200 });
    expect(textOf(r)).toContain('Nothing was changed');
    expect(upstream.seen.some((s) => s.method === 'PATCH')).toBe(false);
    expect(notices).toHaveLength(0);
  });
});
