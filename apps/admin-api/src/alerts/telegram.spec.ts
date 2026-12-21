import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { parseAlertConfig } from './alert-config';
import { AlertDeliveryError, FetchLike, NoopAlertChannel, TelegramAlertChannel } from './telegram';

const TOKEN = 'CANARY-bot-token-0001';
const noSleep = async () => undefined;
const make = (fetchFn: FetchLike, extra: { timeoutMs?: number; maxAttempts?: number; sleep?: (ms: number) => Promise<void> } = {}) =>
  new TelegramAlertChannel({ token: TOKEN, chatId: '-100123', fetchFn, sleep: noSleep, ...extra });
const fail = async (p: Promise<void>) => p.then(() => null, (e) => e as AlertDeliveryError);
const code = async (p: Promise<void>) => (await fail(p))?.code ?? 'sent';

describe('TelegramAlertChannel (fake fetch)', () => {
  it('posts the text to sendMessage with the chat id and without a link preview', async () => {
    const calls: { url: string; body: string }[] = [];
    await make(async (url, init) => (calls.push({ url, body: init.body }), { ok: true, status: 200 })).send('zdravo');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(JSON.parse(calls[0].body)).toEqual({ chat_id: '-100123', text: 'zdravo', disable_web_page_preview: true });
  });

  it('an HTTP error is a failure, never a success (401 is not retried)', async () => {
    let n = 0;
    expect(await code(make(async () => (n++, { ok: false, status: 401 })).send('x'))).toBe('telegram_http_401');
    expect(n).toBe(1);
  });

  it('retries 429 and 5xx up to the limit, then fails honestly', async () => {
    let n = 0;
    expect(await code(make(async () => (n++, { ok: false, status: 503 }), { maxAttempts: 3 }).send('x'))).toBe('telegram_http_503');
    expect(n).toBe(3);
  });

  it('never tries more than 5 times however high maxAttempts is set', async () => {
    let n = 0;
    await fail(make(async () => (n++, { ok: false, status: 500 }), { maxAttempts: 99 }).send('x'));
    expect(n).toBe(5);
  });

  it('succeeds when a retry gets through', async () => {
    let n = 0;
    await make(async () => (++n < 2 ? { ok: false, status: 429 } : { ok: true, status: 200 })).send('x');
    expect(n).toBe(2);
  });

  it('waits what a 429 asks for and passes it on when the tries run out', async () => {
    const sleeps: number[] = [];
    const f: FetchLike = async () => ({ ok: false, status: 429, json: async () => ({ ok: false, parameters: { retry_after: 7 } }) });
    const err = await fail(make(f, { maxAttempts: 2, sleep: async (ms) => void sleeps.push(ms) }).send('x'));
    expect(sleeps).toEqual([7000]);
    expect(err?.code).toBe('telegram_http_429');
    expect(err?.retryAfterMs).toBe(7000);
  });

  it('a hung request ends as telegram_timeout', async () => {
    const hang: FetchLike = (_u, init) => new Promise((_res, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    expect(await code(make(hang, { timeoutMs: 5, maxAttempts: 2 }).send('x'))).toBe('telegram_timeout');
  });

  it('a network error that quotes the URL does not leak the token', async () => {
    const leaky: FetchLike = async (url) => {
      throw new Error(`getaddrinfo failed for ${url}`);
    };
    const e = (await fail(make(leaky).send('x')))!;
    expect(e).toBeInstanceOf(AlertDeliveryError);
    expect(e.code).toBe('telegram_network');
    expect(`${e.message} ${e.stack} ${JSON.stringify(e)}`).not.toContain(TOKEN);
  });

  it('noop sends nothing and fails closed', async () => {
    const ch = new NoopAlertChannel();
    expect(ch.enabled).toBe(false);
    expect(await code(ch.send())).toBe('channel_not_configured');
  });

  it('the token does not leave through JSON, String or inspect of the channel or the config', () => {
    const ch = make(async () => ({ ok: true, status: 200 }));
    const cfg = parseAlertConfig({ ALERT_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: '-100123' });
    for (const text of [JSON.stringify(ch), String(ch), inspect(ch), `${ch}`, JSON.stringify(cfg), inspect(cfg), inspect({ nested: cfg.telegram })]) expect(text).not.toContain(TOKEN);
  });
});

// A real HTTP server on localhost and the real fetch; no call reaches Telegram.
describe('TelegramAlertChannel (local fake server)', () => {
  let server: Server;
  let base: string;
  let handler: (req: IncomingMessage, res: ServerResponse) => void;
  let hits: string[];
  beforeAll(async () => {
    server = createServer((req, res) => {
      hits.push(req.url ?? '');
      handler(req, res);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  beforeEach(() => {
    hits = [];
  });
  const channel = (extra: { timeoutMs?: number; maxAttempts?: number; sleep?: (ms: number) => Promise<void> } = {}) =>
    new TelegramAlertChannel({ token: TOKEN, chatId: '1', baseUrl: base, sleep: noSleep, ...extra });

  it('200 is a success', async () => {
    handler = (_q, res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    await channel().send('x');
    expect(hits).toEqual([`/bot${TOKEN}/sendMessage`]);
  });

  it('429 with retry_after: waits as asked, then the next try succeeds', async () => {
    const sleeps: number[] = [];
    let n = 0;
    handler = (_q, res) => {
      if (++n === 1) res.writeHead(429, { 'content-type': 'application/json' }).end('{"ok":false,"parameters":{"retry_after":2}}');
      else res.writeHead(200).end('{"ok":true}');
    };
    await channel({ sleep: async (ms) => void sleeps.push(ms) }).send('x');
    expect(hits).toHaveLength(2);
    expect(sleeps).toEqual([2000]);
  });

  it('5xx every time: three tries, then telegram_http_502', async () => {
    handler = (_q, res) => res.writeHead(502).end();
    expect(await code(channel().send('x'))).toBe('telegram_http_502');
    expect(hits).toHaveLength(3);
  });

  it('a server that never answers: telegram_timeout', async () => {
    handler = () => undefined;
    expect(await code(channel({ timeoutMs: 50, maxAttempts: 1 }).send('x'))).toBe('telegram_timeout');
  });

  it('a refused connection: telegram_network, and no part of the token in the error', async () => {
    const dead = new TelegramAlertChannel({ token: TOKEN, chatId: '1', baseUrl: 'http://127.0.0.1:1', sleep: noSleep, maxAttempts: 1 });
    const e = (await fail(dead.send('x')))!;
    expect(e.code).toBe('telegram_network');
    expect(`${e.message} ${e.stack}`).not.toContain(TOKEN);
  });
});
