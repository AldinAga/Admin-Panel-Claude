import { ConfirmStore, CONFIRM_TTL_MS } from './confirm';
import { Dispatcher } from './dispatcher';
import { TelegramNotifier } from './telegram';
import { Fake, OTHER_KEY, TEST_KEY, startFake } from './test-support';

const PLAN = '0b7e6a3c-1111-4222-8333-444455556666';
const PRODUCT = '0b7e6a3c-2222-4222-8333-444455556666';
const CLIENT_NAME = 'Zlatna Kasa d.o.o.';

let upstream: Fake;
let telegram: Fake;
let logs: string[];
let notices: string[];
let clock: number;
let store: ConfirmStore;
let d: Dispatcher;

const calls = () => upstream.seen.map((s) => `${s.method} ${s.url}`);
const parse = (text: string) => JSON.parse(text) as Record<string, any>;

function make(extra: Partial<ConstructorParameters<typeof Dispatcher>[0]> = {}): Dispatcher {
  return new Dispatcher({
    upstreamUrl: upstream.url,
    store,
    notifier: { enabled: true, send: async (t) => void notices.push(t) },
    log: (l) => void logs.push(l),
    now: () => clock,
    ...extra,
  });
}

beforeEach(async () => {
  upstream = await startFake((req) => {
    if (req.method === 'GET') return { status: 200, body: { id: PLAN, name: 'Start', priceMinor: 100, clientName: CLIENT_NAME } };
    return { status: 200, body: { id: PLAN, priceMinor: 200, clientName: CLIENT_NAME } };
  });
  telegram = await startFake();
  logs = [];
  notices = [];
  clock = 1_000_000;
  store = new ConfirmStore(() => clock);
  d = make();
});

afterEach(async () => {
  await upstream.close();
  await telegram.close();
});

const update = { productId: PRODUCT, id: PLAN, priceMinor: 200 };

describe('read tools', () => {
  it('run at once, forward the caller\'s key and a bounded page size', async () => {
    const r = await d.call('list_clients', { q: 'zlat' }, { apiKey: TEST_KEY });
    expect(r.isError).toBe(false);
    expect(calls()).toEqual(['GET /admin/v1/clients?q=zlat&limit=25']);
    expect(upstream.seen[0].headers.authorization).toBe(`Bearer ${TEST_KEY}`);
    expect(r.text).not.toContain('confirm_token');
  });

  it('cap the page size at 50 and refuse more', async () => {
    await d.call('list_clients', { limit: 50, cursor: 'abc' }, { apiKey: TEST_KEY });
    expect(calls()).toEqual(['GET /admin/v1/clients?limit=50&cursor=abc']);
    const r = await d.call('list_clients', { limit: 500 }, { apiKey: TEST_KEY });
    expect(r.isError).toBe(true);
    expect(upstream.seen).toHaveLength(1);
  });

  it('refuse an oversized answer with advice instead of cutting it', async () => {
    upstream.reply(() => ({ status: 200, body: { items: ['x'.repeat(500)], nextCursor: 'n' } }));
    const small = make({ maxChars: 100 });
    const r = await small.call('list_clients', {}, { apiKey: TEST_KEY });
    expect(parse(r.text).error.code).toBe('response_too_large');
    expect(r.text).toContain('smaller limit');
  });

  it('keep an answer under the limit whole', async () => {
    upstream.reply(() => ({ status: 200, body: { items: [{ id: 1 }], nextCursor: null } }));
    const r = await d.call('list_clients', {}, { apiKey: TEST_KEY });
    expect(parse(r.text)).toEqual({ items: [{ id: 1 }], nextCursor: null });
  });

  it('never let a path parameter reach another route', async () => {
    for (const id of ['../api-keys', '..', 'a/b', '%2e%2e']) {
      const r = await d.call('get_client', { id }, { apiKey: TEST_KEY });
      expect(r.isError).toBe(true);
    }
    expect(upstream.seen).toHaveLength(0);
  });

  it('refuse an unknown tool and a missing required argument', async () => {
    expect((await d.call('list_api_keys', {}, { apiKey: TEST_KEY })).isError).toBe(true);
    expect((await d.call('get_client', {}, { apiKey: TEST_KEY })).isError).toBe(true);
    expect(upstream.seen).toHaveLength(0);
  });
});

describe('key probe at session start', () => {
  it.each<[number, string]>([
    [200, 'ok'],
    [403, 'ok'],
    [429, 'ok'],
    [401, 'invalid'],
    [500, 'unavailable'],
  ])('answers %i with %s', async (status, verdict) => {
    upstream.reply(() => ({ status, body: {} }));
    expect(await d.probe(TEST_KEY)).toBe(verdict);
    expect(upstream.seen[0].url).toBe('/admin/v1/dashboard');
    expect(upstream.seen[0].headers.authorization).toBe(`Bearer ${TEST_KEY}`);
  });

  it('is unavailable when admin-api cannot be reached', async () => {
    expect(await make({ upstreamUrl: 'http://127.0.0.1:1' }).probe(TEST_KEY)).toBe('unavailable');
  });
});

describe('TOTP errors from admin-api', () => {
  const args = { id: PLAN, reason: 'x', totp: '123456' };

  it('passes a lock on as an error that says: wait, do not retry, do not ask for a new code', async () => {
    upstream.reply((req) =>
      req.method === 'GET'
        ? { status: 200, body: {} }
        : { status: 429, body: { code: 'totp_locked', message: 'Previse pogresnih TOTP kodova.', retryAfterSeconds: 873 }, headers: { 'retry-after': '873' } },
    );
    const r = await d.call('revoke_installation', args, { apiKey: TEST_KEY, elicit: async (): Promise<'accept'> => 'accept' });
    expect(r.isError).toBe(true);
    const e = parse(r.text).error;
    expect(e).toMatchObject({ status: 429, code: 'totp_locked', retryAfterSeconds: 873 });
    expect(e.message).toContain('873');
    expect(e.message).toContain('Do NOT retry');
    expect(e.message).toContain('do NOT ask the human for a new code');
    expect(e.message).not.toMatch(/\bkeys?\b/i);
    expect(e.message).not.toMatch(/try again|retry in|ask the human for the current code/i);
    expect(r.text).not.toContain(TEST_KEY);
    expect(r.text).not.toContain('123456');
  });

  it('takes the wait from Retry-After when the body has none', async () => {
    upstream.reply(() => ({ status: 429, body: { code: 'totp_locked' }, headers: { 'retry-after': '900' } }));
    const t = await d.call('list_clients', {}, { apiKey: TEST_KEY });
    expect(parse(t.text).error).toMatchObject({ code: 'totp_locked', retryAfterSeconds: 900 });
  });

  it('warns that the fifth wrong code revokes the key, and does not suggest trying again', async () => {
    upstream.reply((req) => (req.method === 'GET' ? { status: 200, body: {} } : { status: 401, body: { code: 'totp_required', message: 'Potreban je TOTP.' } }));
    const r = await d.call('revoke_installation', args, { apiKey: TEST_KEY, elicit: async (): Promise<'accept'> => 'accept' });
    const e = parse(r.text).error;
    expect(e).toMatchObject({ status: 401, code: 'totp_required' });
    expect(e.message).toContain('wrong, missing or expired');
    expect(e.message).toContain('FIFTH wrong code permanently revokes this MCP key');
    expect(e.message).toContain('does not lock the owner out');
    expect(e.message).toContain('confirm_token');
    expect(e.message).toContain('Do not guess and do not repeat codes');
    expect(e.message).toContain('at most once');
    expect(e.message).not.toMatch(/try again|retry|within 15 minutes/i);
    expect(r.text).not.toContain(TEST_KEY);
  });

  it('after the revocation every call says the key is invalid, differently from a wrong code, without secrets', async () => {
    upstream.reply(() => ({ status: 401, body: { code: 'api_key_invalid', message: `Kljuc nije vazeci. ${TEST_KEY}` } }));
    const r = await d.call('list_clients', {}, { apiKey: TEST_KEY });
    const e = parse(r.text).error;
    expect(e).toMatchObject({ status: 401, code: 'api_key_invalid' });
    expect(e.message).toContain('no longer valid');
    expect(e.message).toContain('revoked');
    expect(e.message).toContain('Do not retry with this key');
    expect(e.message).toContain('new key');
    expect(e.message).not.toMatch(/wrong, missing or expired|FIFTH/);
    expect(r.text).not.toContain(TEST_KEY);
  });
});

describe('upstream errors', () => {
  it.each([401, 403, 429, 404, 500])('pass status %i on with code and message', async (status) => {
    const headers: Record<string, string> = {};
    if (status === 429) headers['retry-after'] = '12';
    upstream.reply(() => ({ status, body: { code: 'some_code', message: 'Poruka' }, headers }));
    const r = await d.call('get_client', { id: PLAN }, { apiKey: TEST_KEY });
    expect(r.isError).toBe(true);
    const e = parse(r.text).error;
    expect(e).toMatchObject({ status, code: 'some_code', message: 'Poruka' });
    if (status === 429) expect(e.retryAfter).toBe('12');
  });

  it('turn an unreachable API into a clear error, not a crash', async () => {
    const dead = make({ upstreamUrl: 'http://127.0.0.1:1' });
    const r = await dead.call('get_client', { id: PLAN }, { apiKey: TEST_KEY });
    expect(parse(r.text).error.code).toBe('upstream_unreachable');
  });

  it('scrub the key from an upstream message that echoes it', async () => {
    upstream.reply(() => ({ status: 400, body: { code: 'bad', message: `nope ${TEST_KEY}` } }));
    const r = await d.call('get_client', { id: PLAN }, { apiKey: TEST_KEY });
    expect(r.text).not.toContain(TEST_KEY);
  });
});

describe('write tools', () => {
  it('run at once, without a confirmation', async () => {
    const r = await d.call('create_bank_import', { filename: 'izvod.csv', content: 'a;b' }, { apiKey: TEST_KEY });
    expect(r.isError).toBe(false);
    expect(calls()).toEqual(['POST /admin/v1/bank-imports']);
    expect(JSON.parse(upstream.seen[0].body)).toEqual({ filename: 'izvod.csv', content: 'a;b' });
    expect(notices).toEqual([]);
  });

  it('creating or changing a client, and ignoring a bank line, are no longer writes: they ask for a confirmation', async () => {
    for (const [name, args] of [
      ['create_client', { name: 'Novi' }],
      ['update_client', { id: PLAN, notes: 'x' }],
      ['ignore_bank_line', { id: PLAN, lineId: PRODUCT }],
    ] as Array<[string, Record<string, unknown>]>) {
      upstream.seen.length = 0;
      const r = await d.call(name, args, { apiKey: TEST_KEY });
      expect({ name, status: parse(r.text).status }).toEqual({ name, status: 'confirmation_required' });
      expect({ name, mutating: upstream.seen.filter((s) => s.method !== 'GET').length }).toEqual({ name, mutating: 0 });
    }
  });
});

describe('sensitive tools: confirmation', () => {
  it('the first call does not touch upstream except to read, and returns a preview with a token', async () => {
    const r = await d.call('update_plan', update, { apiKey: TEST_KEY });
    expect(r.isError).toBe(false);
    expect(calls()).toEqual([`GET /admin/v1/products/${PRODUCT}/plans/${PLAN}`]);
    const out = parse(r.text);
    expect(out.status).toBe('confirmation_required');
    expect(out.preview.before).toEqual({ priceMinor: 100 });
    expect(out.preview.after).toEqual({ priceMinor: 200 });
    expect(out.preview.route).toContain('PATCH');
    expect(typeof out.confirm_token).toBe('string');
    expect(notices).toEqual([]);
  });

  it('a sensitive tool with no read twin never calls upstream before confirmation', async () => {
    const r = await d.call('create_plan', { productId: PRODUCT, name: 'Pro', priceMinor: 5, currency: 'RSD', period: 'month' }, { apiKey: TEST_KEY });
    expect(parse(r.text).status).toBe('confirmation_required');
    expect(upstream.seen).toHaveLength(0);
  });

  it('the second call with the token and identical parameters executes', async () => {
    const token = parse((await d.call('update_plan', update, { apiKey: TEST_KEY })).text).confirm_token as string;
    upstream.seen.length = 0;
    const r = await d.call('update_plan', { ...update, confirm_token: token }, { apiKey: TEST_KEY });
    expect(r.isError).toBe(false);
    expect(calls()).toEqual([`PATCH /admin/v1/products/${PRODUCT}/plans/${PLAN}`]);
    expect(JSON.parse(upstream.seen[0].body)).toEqual({ priceMinor: 200 });
    expect(upstream.seen[0].headers.authorization).toBe(`Bearer ${TEST_KEY}`);
  });

  it('other parameter values with the token are refused and never reach upstream', async () => {
    const token = parse((await d.call('update_plan', update, { apiKey: TEST_KEY })).text).confirm_token as string;
    upstream.seen.length = 0;
    const r = await d.call('update_plan', { ...update, priceMinor: 1, confirm_token: token }, { apiKey: TEST_KEY });
    expect(parse(r.text).error.code).toBe('confirm_token_invalid');
    expect(upstream.seen).toHaveLength(0);
  });

  it('a token works once', async () => {
    const token = parse((await d.call('update_plan', update, { apiKey: TEST_KEY })).text).confirm_token as string;
    await d.call('update_plan', { ...update, confirm_token: token }, { apiKey: TEST_KEY });
    upstream.seen.length = 0;
    const again = await d.call('update_plan', { ...update, confirm_token: token }, { apiKey: TEST_KEY });
    expect(again.isError).toBe(true);
    expect(upstream.seen).toHaveLength(0);
  });

  it('a token expires after five minutes', async () => {
    const token = parse((await d.call('update_plan', update, { apiKey: TEST_KEY })).text).confirm_token as string;
    upstream.seen.length = 0;
    clock += CONFIRM_TTL_MS;
    const r = await d.call('update_plan', { ...update, confirm_token: token }, { apiKey: TEST_KEY });
    expect(parse(r.text).error.message).toContain('expired');
    expect(upstream.seen).toHaveLength(0);
  });

  it('a token is bound to the key of the caller', async () => {
    const token = parse((await d.call('update_plan', update, { apiKey: TEST_KEY })).text).confirm_token as string;
    upstream.seen.length = 0;
    const r = await d.call('update_plan', { ...update, confirm_token: token }, { apiKey: OTHER_KEY });
    expect(r.isError).toBe(true);
    expect(upstream.seen).toHaveLength(0);
  });

  it('a made-up token executes nothing', async () => {
    const r = await d.call('update_plan', { ...update, confirm_token: 'abc.def' }, { apiKey: TEST_KEY });
    expect(r.isError).toBe(true);
    expect(upstream.seen).toHaveLength(0);
  });

  it('a TOTP-guarded tool asks for the code without burning the token, and forwards it as X-TOTP', async () => {
    const args = { id: PLAN, reason: 'test' };
    const token = parse((await d.call('revoke_installation', args, { apiKey: TEST_KEY })).text).confirm_token as string;
    upstream.seen.length = 0;
    const noCode = await d.call('revoke_installation', { ...args, confirm_token: token }, { apiKey: TEST_KEY });
    expect(parse(noCode.text).error.code).toBe('totp_required');
    expect(upstream.seen).toHaveLength(0);
    const ok = await d.call('revoke_installation', { ...args, confirm_token: token, totp: '123456' }, { apiKey: TEST_KEY });
    expect(ok.isError).toBe(false);
    expect(upstream.seen[0].headers['x-totp']).toBe('123456');
    // The code is not part of what the token is bound to, and it is never in a preview.
    expect(JSON.parse(upstream.seen[0].body)).toEqual({ reason: 'test' });
  });

  it('the TOTP code is not sent on the preview read', async () => {
    await d.call('revoke_installation', { id: PLAN, reason: 'r', totp: '654321' }, { apiKey: TEST_KEY });
    for (const s of upstream.seen) expect(s.headers['x-totp']).toBeUndefined();
  });

  it('extend_period posts days and the expected period end; discount is a PATCH of the subscription', async () => {
    const SUB = '0b7e6a3c-3333-4222-8333-444455556666';
    const ext = { id: SUB, days: 14, expectedPeriodEnd: '2027-01-01T00:00:00.000Z' };
    const t1 = parse((await d.call('extend_period', ext, { apiKey: TEST_KEY })).text).confirm_token as string;
    await d.call('extend_period', { ...ext, confirm_token: t1 }, { apiKey: TEST_KEY });
    const post = upstream.seen.find((s) => s.method === 'POST')!;
    expect(post.url).toBe(`/admin/v1/subscriptions/${SUB}/extend`);
    expect(JSON.parse(post.body)).toEqual({ days: 14, expectedPeriodEnd: '2027-01-01T00:00:00.000Z' });

    const disc = { clientId: CLIENT_ID(), id: SUB, discountPercent: 15, discountUntil: '2027-06-30T00:00:00.000Z' };
    const t2 = parse((await d.call('set_subscription_discount', disc, { apiKey: TEST_KEY })).text).confirm_token as string;
    await d.call('set_subscription_discount', { ...disc, confirm_token: t2 }, { apiKey: TEST_KEY });
    const patch = upstream.seen.find((s) => s.method === 'PATCH')!;
    expect(patch.url).toBe(`/admin/v1/clients/${CLIENT_ID()}/subscriptions/${SUB}`);
    expect(JSON.parse(patch.body)).toEqual({ discountPercent: 15, discountUntil: '2027-06-30T00:00:00.000Z' });
    expect((await d.call('set_subscription_discount', { ...disc, discountPercent: 101 }, { apiKey: TEST_KEY })).isError).toBe(true);
  });
});

function CLIENT_ID(): string {
  return '0b7e6a3c-4444-4222-8333-444455556666';
}

describe('secrets never reach the model', () => {
  const LEAK = {
    id: PLAN,
    name: 'ok',
    totpSecret: 'JBSWY3DPEHPK3PXP',
    otpauthUri: 'otpauth://totp/Admin:a@b.rs?secret=JBSWY3DPEHPK3PXP',
    passwordHash: 'x-hash-value',
    privateKeyPem: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----',
    token: 'long-lived-secret-token',
    nested: { apiKey: 'zzz', note: 'see mk_AbCdEfGhIjKlMnOpQrStUv and pk_AbCdEfGhIjKlMnOpQrStUv' },
    code: 'ACT-1234-ABCD',
  };
  // Values, not field names: the key otpauthUri stays in the answer with the value replaced.
  const LEAKS = ['JBSWY3DPEHPK3PXP', 'otpauth://', 'BEGIN PRIVATE', 'AAAA', 'long-lived-secret-token', 'mk_AbCd', 'pk_AbCd', 'zzz', 'x-hash-value'];
  const SUB = '0b7e6a3c-3333-4222-8333-444455556666';
  const cases: Array<[string, Record<string, unknown>]> = [
    ['get_operator', { id: PLAN }],
    ['list_operators', {}],
    ['list_service_tokens', { productId: PRODUCT }],
    ['list_signing_keys', {}],
    ['update_operator', { id: PLAN, roles: ['support'], totp: '123456' }],
    ['rotate_signing_key', { totp: '123456' }],
    ['revoke_signing_key', { keyId: 'k1', totp: '123456' }],
    ['revoke_service_token', { productId: PRODUCT, tokenId: PLAN, totp: '123456' }],
    ['issue_owner_invite', { subscriptionId: SUB, email: 'a@b.rs', totp: '123456' }],
    ['create_installation_code', { subscriptionId: SUB, kind: 'on_prem', name: 'Kasa 1' }],
  ];

  it.each(cases)('%s: a leaky upstream answer is cleaned', async (name, args) => {
    upstream.reply(() => ({ status: 200, body: LEAK }));
    const r = await d.call(name, args, { apiKey: TEST_KEY, elicit: async (): Promise<'accept'> => 'accept' });
    expect(r.isError).toBe(false);
    for (const secret of LEAKS) expect({ name, secret, leaked: r.text.includes(secret) }).toEqual({ name, secret, leaked: false });
    const out = parse(r.text);
    expect(out.name).toBe('ok');
    for (const k of ['totpSecret', 'otpauthUri', 'passwordHash', 'privateKeyPem', 'token']) expect({ name, k, v: out[k] }).toEqual({ name, k, v: '[removed]' });
    expect(out.nested.apiKey).toBe('[removed]');
  });

  it('keeps the one-time code meant for the customer', async () => {
    upstream.reply(() => ({ status: 200, body: LEAK }));
    const r = await d.call('create_installation_code', { subscriptionId: SUB, kind: 'on_prem', name: 'Kasa 1' }, { apiKey: TEST_KEY, elicit: async (): Promise<'accept'> => 'accept' });
    expect(parse(r.text).code).toBe('ACT-1234-ABCD');
  });

  it('cleans a non-JSON answer, an error message and the preview "before" too', async () => {
    upstream.reply(() => ({ status: 400, body: { code: 'bad', message: 'see otpauth://totp/x?secret=ABC and mk_AbCdEfGhIjKlMnOpQrStUv' } }));
    const e = await d.call('get_client', { id: PLAN }, { apiKey: TEST_KEY });
    expect(e.text).not.toContain('otpauth');
    expect(e.text).not.toContain('mk_AbCd');
    upstream.reply(() => ({ status: 200, body: { notes: 'x', totpSecret: 'JBSWY3DPEHPK3PXP' } }));
    const p = await d.call('update_operator', { id: PLAN, roles: ['a'] }, { apiKey: TEST_KEY });
    expect(p.text).not.toContain('JBSWY3DPEHPK3PXP');
  });
});
describe('sensitive tools: elicitation', () => {
  it('asks the human and executes on accept, without any token', async () => {
    const asked: string[] = [];
    const r = await d.call('update_plan', update, {
      apiKey: TEST_KEY,
      elicit: async (m) => {
        asked.push(m);
        return 'accept';
      },
    });
    expect(r.isError).toBe(false);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('priceMinor');
    expect(r.text).not.toContain('confirm_token');
    expect(calls()).toEqual([`GET /admin/v1/products/${PRODUCT}/plans/${PLAN}`, `PATCH /admin/v1/products/${PRODUCT}/plans/${PLAN}`]);
  });

  it('changes nothing when the human declines or cancels', async () => {
    for (const answer of ['decline', 'cancel'] as const) {
      upstream.seen.length = 0;
      const r = await d.call('update_plan', update, { apiKey: TEST_KEY, elicit: async () => answer });
      expect(r.text).toContain('Nothing was changed');
      expect(calls()).toEqual([`GET /admin/v1/products/${PRODUCT}/plans/${PLAN}`]);
    }
  });

  it('changes nothing when the form fails', async () => {
    const r = await d.call('update_plan', update, {
      apiKey: TEST_KEY,
      elicit: async () => {
        throw new Error('boom');
      },
    });
    expect(r.isError).toBe(true);
    expect(calls()).toEqual([`GET /admin/v1/products/${PRODUCT}/plans/${PLAN}`]);
  });

  it('asks for the TOTP code before showing the form', async () => {
    let asked = 0;
    const elicit = async (): Promise<'accept'> => {
      asked++;
      return 'accept';
    };
    const r = await d.call('revoke_installation', { id: PLAN, reason: 'x' }, { apiKey: TEST_KEY, elicit });
    expect(parse(r.text).error.code).toBe('totp_required');
    expect(asked).toBe(0);
    expect(upstream.seen).toHaveLength(0);
  });

  it('a client with a form never receives a token to replay', async () => {
    const r = await d.call('update_plan', update, { apiKey: TEST_KEY, elicit: async () => 'decline' });
    expect(r.text).not.toMatch(/confirm_token"\s*:/);
  });
});

describe('notice after a sensitive action', () => {
  it('is sent once, only after the action succeeded, and says what happened without names or the key', async () => {
    const real = new TelegramNotifier({ token: '111111:TEST_token_not_real', chatId: '-1', baseUrl: telegram.url });
    const dd = make({ notifier: real });
    const token = parse((await dd.call('update_plan', update, { apiKey: TEST_KEY })).text).confirm_token as string;
    expect(telegram.seen).toHaveLength(0);
    await dd.call('update_plan', { ...update, confirm_token: token }, { apiKey: TEST_KEY });
    expect(telegram.seen).toHaveLength(1);
    expect(telegram.seen[0].url).toBe('/bot111111:TEST_token_not_real/sendMessage');
    const text = JSON.parse(telegram.seen[0].body).text as string;
    expect(text).toContain('update_plan');
    expect(text).toContain('mcp');
    expect(text).toContain(TEST_KEY.slice(0, 7));
    expect(text).not.toContain(CLIENT_NAME);
    expect(text).not.toContain(TEST_KEY);
    expect(text).not.toContain('priceMinor');
  });

  it('is not sent when the API refuses, for reads, or for writes', async () => {
    upstream.reply((req) => (req.method === 'GET' ? { status: 200, body: {} } : { status: 403, body: { code: 'forbidden', message: 'ne' } }));
    const token = parse((await d.call('update_plan', update, { apiKey: TEST_KEY })).text).confirm_token as string;
    await d.call('update_plan', { ...update, confirm_token: token }, { apiKey: TEST_KEY });
    await d.call('list_clients', {}, { apiKey: TEST_KEY });
    await d.call('create_bank_import', { filename: 'izvod.csv', content: 'a' }, { apiKey: TEST_KEY });
    expect(notices).toEqual([]);
  });

  it('a Telegram outage does not fail the action', async () => {
    const down = new TelegramNotifier({ token: '111111:TEST_token_not_real', chatId: '-1', baseUrl: 'http://127.0.0.1:1', log: (l) => void logs.push(l) });
    const dd = make({ notifier: down });
    const token = parse((await dd.call('update_plan', update, { apiKey: TEST_KEY })).text).confirm_token as string;
    const r = await dd.call('update_plan', { ...update, confirm_token: token }, { apiKey: TEST_KEY });
    expect(r.isError).toBe(false);
    expect(logs.join('\n')).not.toContain('TEST_token_not_real');
  });
});

describe('a sensitive request that gets no answer', () => {
  const timedOut = (async () => {
    throw Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' });
  }) as unknown as typeof fetch;
  const refused = (async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  }) as unknown as typeof fetch;
  const accept = async (): Promise<'accept'> => 'accept';

  it('sends one "outcome unknown" notice through the same channel, without names, parameters or the key', async () => {
    const real = new TelegramNotifier({ token: '111111:TEST_token_not_real', chatId: '-1', baseUrl: telegram.url });
    const dd = make({ notifier: real, fetchFn: timedOut });
    const r = await dd.call('update_plan', update, { apiKey: TEST_KEY, elicit: accept });
    expect(parse(r.text).error.code).toBe('upstream_unreachable');
    expect(telegram.seen).toHaveLength(1);
    const text = JSON.parse(telegram.seen[0].body).text as string;
    expect(text).toContain('NEPOZNAT');
    expect(text).toContain('Proverite stanje u adminu');
    expect(text).toContain('update_plan');
    expect(text).toContain('mcp');
    expect(text).toContain(TEST_KEY.slice(0, 7));
    expect(text).not.toContain(TEST_KEY);
    expect(text).not.toContain(CLIENT_NAME);
    expect(text).not.toContain('priceMinor');
    expect(text).not.toContain('TEST_token_not_real');
  });

  it('is not announced for a refused connection (nothing was sent), a read, or a write without confirmation', async () => {
    const dd = make({ fetchFn: refused });
    await dd.call('update_plan', update, { apiKey: TEST_KEY, elicit: accept });
    const timeoutDd = make({ fetchFn: timedOut });
    await timeoutDd.call('list_clients', {}, { apiKey: TEST_KEY });
    await timeoutDd.call('create_bank_import', { filename: 'izvod.csv', content: 'a' }, { apiKey: TEST_KEY });
    expect(notices).toEqual([]);
  });

});

describe('the key stays out of everything', () => {
  it('is not in results, logs or notices across read, write and sensitive calls', async () => {
    const token = parse((await d.call('update_plan', update, { apiKey: TEST_KEY })).text).confirm_token as string;
    const results = [
      await d.call('list_clients', {}, { apiKey: TEST_KEY }),
      await d.call('create_bank_import', { filename: 'izvod.csv', content: 'a' }, { apiKey: TEST_KEY }),
      await d.call('update_plan', { ...update, confirm_token: token }, { apiKey: TEST_KEY }),
    ];
    const all = [...results.map((r) => r.text), ...logs, ...notices].join('\n');
    expect(all).not.toContain(TEST_KEY);
    expect(logs.length).toBeGreaterThan(0);
  });
});
