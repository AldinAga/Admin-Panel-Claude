import { AlertDeliveryError, FetchLike, NoopAlertChannel, TelegramAlertChannel } from './telegram';

const TOKEN = 'CANARY-bot-token-0001';
const noSleep = async () => undefined;
const make = (fetchFn: FetchLike, extra: { timeoutMs?: number; maxAttempts?: number } = {}) =>
  new TelegramAlertChannel({ token: TOKEN, chatId: '-100123', fetchFn, sleep: noSleep, ...extra });
const code = async (p: Promise<void>) => p.then(() => 'sent', (e) => (e as AlertDeliveryError).code);

describe('TelegramAlertChannel (fake HTTP)', () => {
  it('posts the text to sendMessage with the chat id', async () => {
    const calls: { url: string; body: string }[] = [];
    await make(async (url, init) => (calls.push({ url, body: init.body }), { ok: true, status: 200 })).send('zdravo');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(JSON.parse(calls[0].body)).toMatchObject({ chat_id: '-100123', text: 'zdravo' });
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

  it('succeeds when a retry gets through', async () => {
    let n = 0;
    await make(async () => (++n < 2 ? { ok: false, status: 429 } : { ok: true, status: 200 })).send('x');
    expect(n).toBe(2);
  });

  it('a hung request ends as telegram_timeout', async () => {
    const hang: FetchLike = (_u, init) => new Promise((_res, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    expect(await code(make(hang, { timeoutMs: 5, maxAttempts: 2 }).send('x'))).toBe('telegram_timeout');
  });

  it('a network error that quotes the URL does not leak the token', async () => {
    const leaky: FetchLike = async (url) => {
      throw new Error(`getaddrinfo failed for ${url}`);
    };
    let caught: unknown;
    try {
      await make(leaky).send('x');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(AlertDeliveryError);
    const e = caught as AlertDeliveryError;
    expect(e.code).toBe('telegram_network');
    expect(`${e.message} ${e.stack} ${JSON.stringify(e)}`).not.toContain(TOKEN);
  });

  it('noop sends nothing and fails closed', async () => {
    const ch = new NoopAlertChannel();
    expect(ch.enabled).toBe(false);
    expect(await code(ch.send())).toBe('channel_not_configured');
  });
});
