// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as configGet } from '../demo/config/route';
import { GET as listGet, POST as createPost } from '../demo/tenants/route';
import { DELETE as deleteTenant } from '../demo/tenants/[id]/route';
import { POST as resetTenant } from '../demo/tenants/[id]/reset/route';
import { operatorLabel } from '@/lib/demo-bff';

const ORIGIN = 'http://localhost:3100';
const BASE = 'http://cloud-api.internal:3999/api/v1';
const TOKEN = 'demo-token-0123456789abcdef-0123456789abcdef';
const ID = '3f2b8c1e-5d4a-4b7e-9c10-0a1b2c3d4e5f';
const OWNER = { id: 'op-1', email: 'vlasnik@e2e.test', name: 'Vlasnik', roles: ['owner'], permissions: ['operator.manage'] };
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

const get = (path: string, headers: Record<string, string> = { cookie: 'ap_session=S' }) => new Request(`${ORIGIN}${path}`, { headers });
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { cookie: 'ap_session=S', 'x-admin-web': '1', origin: ORIGIN, 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const del = (path: string, body: unknown = { name: 'Demo' }, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}${path}`, {
    method: 'DELETE',
    headers: { cookie: 'ap_session=S', 'x-admin-web': '1', origin: ORIGIN, 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const listed = (over: Record<string, unknown> = {}) => ({
  id: ID,
  name: 'Demo',
  slug: 'demo',
  locationId: 'loc',
  demoSeededAt: null,
  demoSeedVersion: 1,
  createdAt: '2026-12-19T08:00:00.000Z',
  ...over,
});

const credentials = {
  replayed: false,
  tenantId: ID,
  name: 'Demo',
  locationId: 'loc',
  ownerEmail: 'demo@demo.test',
  password: 'one-time-password',
  demoSeededAt: '2026-12-20T10:00:00.000Z',
  employees: [{ code: 'K1', name: 'Marko', role: 'waiter', pin: '4821' }],
};

let fetchMock: ReturnType<typeof vi.fn>;
let me: unknown;
let demo: (url: string, init: RequestInit) => Response | Promise<Response>;
const demoCalls = () => fetchMock.mock.calls.filter(([url]) => !String(url).includes('/admin/v1/auth/me'));
const headersOf = (call: unknown[]) => (call[1] as { headers: Record<string, string> }).headers;

beforeEach(() => {
  me = OWNER;
  demo = () => json(200, []);
  fetchMock = vi.fn(async (url: unknown, init: unknown) =>
    String(url).includes('/admin/v1/auth/me') ? json(200, me) : demo(String(url), init as RequestInit),
  ) as unknown as typeof fetchMock;
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('DEMO_API_URL', BASE);
  vi.stubEnv('DEMO_ADMIN_TOKEN', TOKEN);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const everyRoute: Array<[string, () => Promise<Response>]> = [
  ['config', () => configGet(get('/api/demo/config'))],
  ['list', () => listGet(get('/api/demo/tenants'))],
  ['create', () => createPost(post('/api/demo/tenants', {}, { 'idempotency-key': 'k-1' }))],
  ['reset', () => resetTenant(post(`/api/demo/tenants/${ID}/reset`, undefined), ctx(ID))],
  ['delete', () => deleteTenant(del(`/api/demo/tenants/${ID}`), ctx(ID))],
];

describe('access: owner role only', () => {
  it.each(everyRoute)('%s answers 403 to an operator without the owner role and never calls cloud-api', async (_n, call) => {
    me = { ...OWNER, roles: ['support', 'finance'], permissions: ['operator.manage', 'outbox.manage'] };
    const res = await call();
    expect(res.status).toBe(403);
    expect(demoCalls()).toHaveLength(0);
  });

  it.each(everyRoute)('%s answers 401 without a session cookie and calls nothing', async (_n, call) => {
    // The session cookie is part of the request each route builds, so strip it by making admin-api refuse the token.
    fetchMock.mockImplementation(async () => json(401, { code: 'session_invalid', message: 'x' }));
    expect((await call()).status).toBe(401);
    expect(demoCalls()).toHaveLength(0);
  });

  // No ap_session cookie at all; the mutating ones carry valid CSRF headers, so the 401 comes from the missing session.
  const noCookie: Array<[string, () => Promise<Response>]> = [
    ['config', () => configGet(get('/api/demo/config', {}))],
    ['list', () => listGet(get('/api/demo/tenants', {}))],
    ['create', () => createPost(post('/api/demo/tenants', {}, { cookie: '', 'idempotency-key': 'k-1' }))],
    ['reset', () => resetTenant(post(`/api/demo/tenants/${ID}/reset`, undefined, { cookie: '' }), ctx(ID))],
    ['delete', () => deleteTenant(del(`/api/demo/tenants/${ID}`, { name: 'Demo' }, { cookie: '' }), ctx(ID))],
  ];
  it.each(noCookie)('%s answers 401 for a request with no cookie at all, before any upstream call', async (_n, call) => {
    const res = await call();
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('CSRF on every mutating demo route', () => {
  const noOrigin = (extra: Record<string, string> = {}) => ({ cookie: 'ap_session=S', 'x-admin-web': '1', 'content-type': 'application/json', ...extra });
  const mutating: Array<[string, (h: Record<string, string>) => Promise<Response>]> = [
    ['create', (h) => createPost(post('/api/demo/tenants', {}, { 'idempotency-key': 'k', ...h }))],
    ['reset', (h) => resetTenant(post(`/api/demo/tenants/${ID}/reset`, undefined, h), ctx(ID))],
    ['delete', (h) => deleteTenant(del(`/api/demo/tenants/${ID}`, { name: 'Demo' }, h), ctx(ID))],
  ];
  const bad: Array<[string, Record<string, string>]> = [
    ['without the custom header', { 'x-admin-web': '0' }],
    ['from a foreign Origin', { origin: 'https://evil.example' }],
    ['from an opaque null Origin', { origin: 'null' }],
    ['from the same host on another port', { origin: 'http://localhost:3101' }],
  ];
  for (const [route, call] of mutating) {
    it.each(bad)(`${route} is refused %s, before any upstream call`, async (_n, headers) => {
      const res = await call(headers);
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('csrf_rejected');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }

  it.each([
    ['create', () => createPost(new Request(`${ORIGIN}/api/demo/tenants`, { method: 'POST', headers: noOrigin({ 'idempotency-key': 'k' }), body: '{}' }))],
    ['reset', () => resetTenant(new Request(`${ORIGIN}/api/demo/tenants/${ID}/reset`, { method: 'POST', headers: noOrigin() }), ctx(ID))],
    ['delete', () => deleteTenant(new Request(`${ORIGIN}/api/demo/tenants/${ID}`, { method: 'DELETE', headers: noOrigin(), body: '{"name":"Demo"}' }), ctx(ID))],
  ])('%s is refused without any Origin header', async (_n, call) => {
    const res = await (call as () => Promise<Response>)();
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('access: owner role only (continued)', () => {

  it('lets the owner through to a configured cloud-api', async () => {
    expect((await listGet(get('/api/demo/tenants'))).status).toBe(200);
    expect(demoCalls()).toHaveLength(1);
  });
});

describe('forwarding', () => {
  it('sends the token and an operator label taken from the session, and ignores a browser-sent x-operator', async () => {
    await listGet(get('/api/demo/tenants', { cookie: 'ap_session=S', 'x-operator': 'attacker', 'x-internal-job-token': 'browser-token' }));
    const [call] = demoCalls();
    expect(call![0]).toBe(`${BASE}/internal/demo-tenants`);
    const h = headersOf(call!);
    expect(h['x-internal-job-token']).toBe(TOKEN);
    expect(h['x-operator']).toBe('vlasnik@e2e.test');
  });

  it('reads config from internal/demo-tenants/config', async () => {
    await configGet(get('/api/demo/config'));
    expect(demoCalls()[0]![0]).toBe(`${BASE}/internal/demo-tenants/config`);
  });

  it('requires an Idempotency-Key on create and forwards it with the name', async () => {
    const missing = await createPost(post('/api/demo/tenants', { name: 'X' }));
    expect(missing.status).toBe(400);
    expect((await missing.json()).code).toBe('idempotency_key_required');
    expect(demoCalls()).toHaveLength(0);

    demo = () => json(201, credentials);
    await createPost(post('/api/demo/tenants', { name: '  Moj demo ' }, { 'idempotency-key': 'attempt-123' }));
    const [call] = demoCalls();
    expect(call![0]).toBe(`${BASE}/internal/demo-tenants`);
    expect((call![1] as RequestInit).method).toBe('POST');
    expect(headersOf(call!)['Idempotency-Key']).toBe('attempt-123');
    expect(JSON.parse((call![1] as RequestInit).body as string)).toEqual({ name: 'Moj demo' });
  });

  it('refuses an over-long Idempotency-Key and an over-long name', async () => {
    expect((await createPost(post('/api/demo/tenants', {}, { 'idempotency-key': 'k'.repeat(201) }))).status).toBe(400);
    expect((await createPost(post('/api/demo/tenants', { name: 'n'.repeat(121) }, { 'idempotency-key': 'k' }))).status).toBe(400);
    expect(demoCalls()).toHaveLength(0);
  });

  it('sends reset and delete to the tenant path and nothing else', async () => {
    demo = () => json(200, credentials);
    await resetTenant(post(`/api/demo/tenants/${ID}/reset`, undefined), ctx(ID));
    demo = (_u, init) => (init.method === 'GET' ? json(200, [listed()]) : json(200, { deleted: true }));
    await deleteTenant(del(`/api/demo/tenants/${ID}`), ctx(ID));
    const [reset, lookup, remove] = demoCalls();
    expect([reset![0], (reset![1] as RequestInit).method]).toEqual([`${BASE}/internal/demo-tenants/${ID}/reset`, 'POST']);
    expect([lookup![0], (lookup![1] as RequestInit).method]).toEqual([`${BASE}/internal/demo-tenants`, 'GET']);
    expect([remove![0], (remove![1] as RequestInit).method]).toEqual([`${BASE}/internal/demo-tenants/${ID}`, 'DELETE']);
  });

  it('sends no Idempotency-Key on reset: cloud-api reads none and has no replay for it', async () => {
    demo = () => json(200, credentials);
    await resetTenant(post(`/api/demo/tenants/${ID}/reset`, undefined, { 'idempotency-key': 'browser-key' }), ctx(ID));
    expect(headersOf(demoCalls()[0]!)['Idempotency-Key']).toBeUndefined();
  });

  it('turns a path that is not a UUID into a 404 without calling cloud-api (no path injection, config cannot be deleted)', async () => {
    for (const id of ['config', '..', 'a/b', '%2e%2e', `${ID}x`]) {
      expect((await deleteTenant(del('/api/demo/tenants/x'), ctx(id))).status).toBe(404);
      expect((await resetTenant(post('/api/demo/tenants/x/reset', undefined), ctx(id))).status).toBe(404);
    }
    expect(demoCalls()).toHaveLength(0);
  });
});

describe('credentials stay out of caches', () => {
  it('marks create, replay, reset and list answers no-store and relays the allow-listed body', async () => {
    demo = () => json(201, credentials, { 'Cache-Control': 'max-age=999' });
    const created = await createPost(post('/api/demo/tenants', {}, { 'idempotency-key': 'k' }));
    expect(created.status).toBe(201);
    expect(created.headers.get('cache-control')).toBe('no-store');
    const { replayed: _dropped, ...allowed } = credentials;
    expect(await created.json()).toEqual(allowed);

    demo = () => json(200, { replayed: true, tenant: listed() });
    const replay = await createPost(post('/api/demo/tenants', {}, { 'idempotency-key': 'k' }));
    expect(replay.status).toBe(200);
    expect(replay.headers.get('cache-control')).toBe('no-store');
    expect(await replay.json()).toEqual({ replayed: true, tenant: listed() });

    demo = () => json(200, { ...credentials, password: 'second-password' });
    const reset = await resetTenant(post(`/api/demo/tenants/${ID}/reset`, undefined), ctx(ID));
    expect(reset.headers.get('cache-control')).toBe('no-store');
    expect((await reset.json()).password).toBe('second-password');

    demo = () => json(200, []);
    expect((await listGet(get('/api/demo/tenants'))).headers.get('cache-control')).toBe('no-store');
  });
});

describe('error mapping', () => {
  it.each([401, 403, 503])('maps an upstream %i to the same generic 503 and leaks none of its detail', async (status) => {
    demo = () => json(status, { message: `internal detail ${BASE} DEMO_ADMIN_TOKEN` });
    const res = await listGet(get('/api/demo/tenants'));
    const text = await res.text();
    expect(res.status).toBe(503);
    expect(JSON.parse(text)).toEqual({ code: 'demo_unavailable', message: 'Demo administracija nije dostupna' });
    expect(text).not.toMatch(/internal detail|cloud-api|DEMO_ADMIN_TOKEN/);
  });

  it('answers a 404 and a 409 with a fixed message and never relays the upstream text', async () => {
    demo = () => json(404, { message: `upstream 404 text ${BASE} tenant secret-slug` });
    const gone = await resetTenant(post(`/api/demo/tenants/${ID}/reset`, undefined), ctx(ID));
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ code: 'demo_not_found', message: 'Demo restoran više ne postoji.' });

    demo = () => json(409, { message: 'Samo demo restoran može da se resetuje. upstream 409 text' });
    const conflict = await resetTenant(post(`/api/demo/tenants/${ID}/reset`, undefined), ctx(ID));
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ code: 'demo_conflict', message: 'Radnja nije dozvoljena za ovaj restoran.' });
  });

  it('maps a 5xx to a retryable 502 without the upstream body', async () => {
    demo = () => json(500, { message: 'stack trace at /srv/cloud-api' });
    const res = await listGet(get('/api/demo/tenants'));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: 'demo_upstream_error', message: 'Nije uspelo, probajte ponovo' });
  });

  it('answers 502 when cloud-api is unreachable, without echoing the URL, the token or the error text', async () => {
    demo = () => {
      throw new TypeError(`fetch failed: connect ECONNREFUSED ${BASE} token=${TOKEN}`);
    };
    const res = await listGet(get('/api/demo/tenants'));
    const text = await res.text();
    expect(res.status).toBe(502);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('ECONNREFUSED');
    expect(text).not.toContain('cloud-api');
  });

  it('never writes the token or a credential to the console, success or failure', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    demo = () => json(201, credentials);
    await createPost(post('/api/demo/tenants', {}, { 'idempotency-key': 'k' }));
    demo = () => json(500, {});
    await listGet(get('/api/demo/tenants'));
    demo = () => {
      throw new Error(TOKEN);
    };
    await listGet(get('/api/demo/tenants'));
    const printed = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    expect(printed).not.toContain(TOKEN);
    expect(printed).not.toContain('one-time-password');
  });
});

describe('delete', () => {
  const upstream = (tenants: unknown[], onDelete: () => Response) => {
    demo = (_u, init) => (init.method === 'GET' ? json(200, tenants) : onDelete());
  };
  const deletes = () => demoCalls().filter((c) => (c[1] as RequestInit).method === 'DELETE');

  const answers: Array<[string, () => Response]> = [
    ['204', () => new Response(null, { status: 204 })],
    ['200 with an empty body', () => new Response('', { status: 200 })],
    ['200 {deleted:true}', () => json(200, { deleted: true })],
  ];
  it.each(answers)('treats an upstream %s as success', async (_n, answer) => {
    upstream([listed()], answer);
    const res = await deleteTenant(del(`/api/demo/tenants/${ID}`), ctx(ID));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(deletes()).toHaveLength(1);
  });

  it('deletes when the typed name matches the upstream name, trimmed', async () => {
    upstream([listed({ name: 'Demo Konoba' })], () => json(200, { deleted: true }));
    const res = await deleteTenant(del(`/api/demo/tenants/${ID}`, { name: '  Demo Konoba ' }), ctx(ID));
    expect(res.status).toBe(200);
    expect(deletes()).toHaveLength(1);
  });

  it.each(['demo konoba', 'Demo', 'Demo Konoba 2'])('answers 409 for the typed name "%s" and never calls DELETE', async (typed) => {
    upstream([listed({ name: 'Demo Konoba' })], () => json(200, { deleted: true }));
    const res = await deleteTenant(del(`/api/demo/tenants/${ID}`, { name: typed }), ctx(ID));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: 'demo_conflict', message: 'Radnja nije dozvoljena za ovaj restoran.' });
    expect(deletes()).toHaveLength(0);
  });

  it('answers 404 for an id that is not in the upstream list and never calls DELETE', async () => {
    upstream([listed({ id: '11111111-1111-4111-8111-111111111111' })], () => json(200, { deleted: true }));
    const res = await deleteTenant(del(`/api/demo/tenants/${ID}`), ctx(ID));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: 'demo_not_found', message: 'Demo restoran više ne postoji.' });
    expect(deletes()).toHaveLength(0);
  });

  it.each([null, {}, { name: '' }, { name: '   ' }, { name: 5 }, { name: 'n'.repeat(121) }])(
    'answers 400 for the body %j and calls nothing upstream',
    async (body) => {
      const res = await deleteTenant(del(`/api/demo/tenants/${ID}`, body), ctx(ID));
      expect(res.status).toBe(400);
      expect(demoCalls()).toHaveLength(0);
    },
  );

  it('maps a failing upstream list to the generic answers and never calls DELETE', async () => {
    demo = () => json(500, { message: 'stack trace' });
    expect((await deleteTenant(del(`/api/demo/tenants/${ID}`), ctx(ID))).status).toBe(502);
    expect(deletes()).toHaveLength(0);
  });
});

describe('only allow-listed upstream fields reach the browser', () => {
  const junk = { internalNote: 'do not leak', dbPassword: 'x', nested: { secret: 1 } };
  const text = async (res: Response) => JSON.stringify(await res.json());

  it('list items', async () => {
    demo = () => json(200, [{ ...listed(), ...junk, billingAccountId: 'acct-9' }]);
    const body = await (await listGet(get('/api/demo/tenants'))).json();
    expect(body).toEqual([listed()]);
  });

  it('create, replayed create (also inside tenant), reset and employees', async () => {
    const withJunk = { ...credentials, ...junk, employees: [{ ...credentials.employees[0], passwordHash: 'h' }] };
    demo = () => json(201, withJunk);
    const created = await text(await createPost(post('/api/demo/tenants', {}, { 'idempotency-key': 'k' })));
    expect(created).not.toMatch(/internalNote|dbPassword|nested|passwordHash/);
    expect(created).toContain('one-time-password');

    demo = () => json(200, { replayed: true, tenant: { ...listed(), ...junk }, ...junk });
    const replay = await text(await createPost(post('/api/demo/tenants', {}, { 'idempotency-key': 'k' })));
    expect(replay).not.toMatch(/internalNote|dbPassword|nested/);

    demo = () => json(200, withJunk);
    const reset = await text(await resetTenant(post(`/api/demo/tenants/${ID}/reset`, undefined), ctx(ID)));
    expect(reset).not.toMatch(/internalNote|dbPassword|nested|passwordHash/);
  });

  it('config', async () => {
    const config = { mail: { allowed: true, misconfigured: false, smtpHost: 'mail.internal' }, fiscal: { blocked: false, reason: 'not_implemented' }, limit: { max: null }, ...junk };
    demo = () => json(200, config);
    const body = await (await configGet(get('/api/demo/config'))).json();
    expect(body).toEqual({ mail: { allowed: true, misconfigured: false }, fiscal: { blocked: false, reason: 'not_implemented' }, limit: { max: null } });
  });

  it('answers 502, not a pass-through, when a success body has the wrong shape', async () => {
    demo = () => json(200, { unexpected: 'shape', secret: 'x' });
    const res = await listGet(get('/api/demo/tenants'));
    expect(res.status).toBe(502);
    expect(await text(res)).not.toContain('secret');
  });
});

describe('not configured', () => {
  it.each([
    ['URL', 'DEMO_API_URL'],
    ['token', 'DEMO_ADMIN_TOKEN'],
  ])('answers a clear 503 "not configured" for an owner when the %s is empty, and does not call cloud-api', async (_n, name) => {
    vi.stubEnv(name, '');
    for (const [, call] of everyRoute) {
      const res = await call();
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ code: 'demo_not_configured', message: 'Demo administracija nije podešena' });
    }
    expect(demoCalls()).toHaveLength(0);
  });

  it('still tells a non-owner 403 first, so configuration state is not disclosed to them', async () => {
    vi.stubEnv('DEMO_API_URL', '');
    me = { ...OWNER, roles: ['sales'] };
    expect((await listGet(get('/api/demo/tenants'))).status).toBe(403);
  });
});

describe('operatorLabel', () => {
  it('is the e-mail reduced to header-safe ASCII, capped at 100 characters', () => {
    expect(operatorLabel({ id: 'x', email: 'ana.p@firma.rs' })).toBe('ana.p@firma.rs');
    expect(operatorLabel({ id: 'x', email: 'a b\r\nx-evil: 1@x.rs' })).not.toMatch(/[\r\n :]/);
    expect(operatorLabel({ id: 'x', email: 'a'.repeat(300) })).toHaveLength(100);
  });
  it('falls back to the operator id when there is no e-mail', () => {
    expect(operatorLabel({ id: 'op-9' })).toBe('operator:op-9');
  });
});
