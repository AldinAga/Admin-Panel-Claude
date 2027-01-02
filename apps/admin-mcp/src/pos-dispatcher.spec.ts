import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ConfirmStore } from './confirm';
import { Dispatcher } from './dispatcher';
import { LIST_RESTAURANTS, POS_TOOLS } from './pos-tools';
import { PosRegistry } from './pos-upstreams';
import { createHttpServer } from './server';
import { Fake, TEST_KEY, startFake } from './test-support';
import { TOOLS } from './tools';

const POS_KEY = 'mk_PosKeyNotReal0123456789abcdefAAA';
const POS_KEY_2 = 'mk_PosKeyTwoNotReal0123456789abcdefB';
const ID = '0b7e6a3c-1111-4222-8333-444455556666';
const SCOPE_OK = { status: 422, body: { code: 'unprocessable' } };

let admin: Fake;
let pos: Fake;
let telegram: string[];
let logs: string[];
let d: Dispatcher;

const parse = (text: string) => JSON.parse(text) as Record<string, any>;
const posChanges = () => pos.seen.filter((s) => s.method !== 'GET');
const everything = () => [telegram.join('\n'), logs.join('\n')].join('\n');

function make(list = [{ name: 'Bella Vista', url: pos.url, key: POS_KEY }, { name: 'Bella Notte', url: pos.url, key: POS_KEY_2 }, { name: 'Konoba', url: pos.url, key: POS_KEY_2 }]): Dispatcher {
  return new Dispatcher({
    upstreamUrl: admin.url,
    store: new ConfirmStore(),
    notifier: { enabled: true, send: async (t) => void telegram.push(t) },
    log: (l) => void logs.push(l),
    pos: new PosRegistry(list),
  });
}

beforeEach(async () => {
  admin = await startFake((r) => (r.method === 'PATCH' ? SCOPE_OK : { status: 200, body: {} }));
  pos = await startFake((r) => (r.method === 'GET' ? { status: 200, body: { id: ID, name: 'Pizza', basePriceMinor: 90000 } } : { status: 200, body: { id: ID } }));
  telegram = [];
  logs = [];
  d = make();
});
afterEach(async () => {
  await admin.close();
  await pos.close();
});

const price = { restaurant: 'Bella Vista', id: ID, basePriceMinor: 95000 };

describe('which restaurant a tool acts on', () => {
  it('refuses an unknown name, listing names only, and sends nothing anywhere', async () => {
    const r = await d.call('list_pos_products', { restaurant: 'Nepoznat' }, { apiKey: TEST_KEY });
    expect(r.isError).toBe(true);
    expect(parse(r.text).error.code).toBe('restaurant_unknown');
    expect(r.text).toContain('Bella Vista, Bella Notte, Konoba');
    for (const secret of [POS_KEY, POS_KEY_2, pos.url, 'http://']) expect(r.text).not.toContain(secret);
    expect(pos.seen).toHaveLength(0);
  });

  it('refuses an ambiguous name and a blank one', async () => {
    const amb = await d.call('list_pos_products', { restaurant: 'bella' }, { apiKey: TEST_KEY });
    expect(parse(amb.text).error.code).toBe('restaurant_ambiguous');
    expect(amb.text).toContain('Bella Vista');
    expect(amb.text).toContain('Bella Notte');
    expect(amb.text).not.toContain('Konoba');
    expect((await d.call('list_pos_products', { restaurant: '' }, { apiKey: TEST_KEY })).isError).toBe(true);
    expect((await d.call('list_pos_products', {}, { apiKey: TEST_KEY })).isError).toBe(true);
    expect(pos.seen).toHaveLength(0);
  });

  it('finds a restaurant in any case, or by a unique part of its name, and uses ITS key', async () => {
    await d.call('list_pos_products', { restaurant: 'BELLA vista' }, { apiKey: TEST_KEY });
    await d.call('list_pos_products', { restaurant: 'konob' }, { apiKey: TEST_KEY });
    expect(pos.seen.map((s) => s.headers.authorization)).toEqual([`Bearer ${POS_KEY}`, `Bearer ${POS_KEY_2}`]);
  });

  it('a change needs the exact name: a part of a name is refused, the names are listed, nothing is sent', async () => {
    const r = await d.call('update_pos_product', { ...price, restaurant: 'konob' }, { apiKey: TEST_KEY });
    expect(r.isError).toBe(true);
    expect(parse(r.text).error.code).toBe('restaurant_unknown');
    expect(r.text).toContain('Bella Vista, Bella Notte, Konoba');
    for (const secret of [POS_KEY, POS_KEY_2, pos.url]) expect(r.text).not.toContain(secret);
    expect(pos.seen).toHaveLength(0);
    // the same part still works for a read, and the full name in any case works for a change
    await d.call('list_pos_products', { restaurant: 'konob' }, { apiKey: TEST_KEY });
    expect(pos.seen).toHaveLength(1);
  });

  it('lists names only, after checking the caller key', async () => {
    const r = await d.call(LIST_RESTAURANTS, {}, { apiKey: TEST_KEY });
    expect(parse(r.text)).toEqual({ restaurants: ['Bella Vista', 'Bella Notte', 'Konoba'] });
    expect(pos.seen).toHaveLength(0);
    expect(admin.seen).toHaveLength(1);
    admin.reply(() => ({ status: 401, body: { code: 'api_key_invalid' } }));
    expect(parse((await d.call(LIST_RESTAURANTS, {}, { apiKey: TEST_KEY })).text).error.code).toBe('api_key_invalid');
  });

  it('has no POS tools at all when no list was given', async () => {
    const bare = new Dispatcher({ upstreamUrl: admin.url, store: new ConfirmStore(), notifier: { enabled: false, send: async () => undefined }, log: () => undefined });
    expect(bare.posEnabled).toBe(false);
    const r = await bare.call('list_pos_products', { restaurant: 'x' }, { apiKey: TEST_KEY });
    expect(parse(r.text).error.code).toBe('pos_not_configured');
    expect(r.text).toContain('POS nije podešen');
    expect(admin.seen).toHaveLength(0);
  });
});

describe('the caller must pass their own admin key first', () => {
  it('refuses a POS change when the admin key lacks the sensitive scope, and sends nothing to the POS', async () => {
    admin.reply(() => ({ status: 403, body: { code: 'scope_insufficient', message: 'x' } }));
    for (const call of [d.call('update_pos_product', price, { apiKey: TEST_KEY }), d.call('update_pos_product', { ...price, confirm_token: 'whatever' }, { apiKey: TEST_KEY })]) {
      const r = await call;
      expect(parse(r.text).error.code).toBe('scope_insufficient');
    }
    expect(pos.seen).toHaveLength(0);
  });

  it('checks the sensitive scope on a change and the read scope on a read, with the caller key', async () => {
    await d.call('list_pos_products', { restaurant: 'Konoba' }, { apiKey: TEST_KEY });
    await d.call('update_pos_product', { ...price, restaurant: 'Konoba' }, { apiKey: TEST_KEY });
    expect(admin.seen.map((s) => `${s.method} ${s.url}`)).toEqual(['GET /admin/v1/dashboard', 'GET /admin/v1/operators?limit=1', 'PATCH /admin/v1/clients/00000000-0000-4000-8000-000000000000']);
    expect(admin.seen.every((s) => s.headers.authorization === `Bearer ${TEST_KEY}`)).toBe(true);
    expect(admin.seen[2].body).toBe('{}');
  });

  // Role of the operator: only the owner holds operator.manage, so GET /operators is 200 for the owner and 403 "forbidden" for the rest.
  const operatorsAnswer = (role: 'owner' | 'other') => (r: { method: string; url: string }) => {
    if (r.url.startsWith('/admin/v1/operators')) return role === 'owner' ? { status: 200, body: { items: [] } } : { status: 403, body: { code: 'forbidden', message: 'x' } };
    return r.method === 'PATCH' ? SCOPE_OK : { status: 200, body: {} };
  };

  it('lets only the owner change a POS: an operator with another role is refused with 403 forbidden, but may read', async () => {
    admin.reply(operatorsAnswer('other'));
    const change = await d.call('update_pos_product', price, { apiKey: TEST_KEY });
    expect(parse(change.text).error).toMatchObject({ status: 403, code: 'forbidden' });
    expect(change.text).toContain('owner');
    const del = await d.call('delete_pos_product', { restaurant: 'Bella Vista', id: ID }, { apiKey: TEST_KEY, elicit: async (): Promise<'accept'> => 'accept' });
    expect(parse(del.text).error.code).toBe('forbidden');
    const read = await d.call('list_pos_products', { restaurant: 'Bella Vista' }, { apiKey: TEST_KEY });
    expect(read.isError).toBe(false);
    expect(pos.seen.filter((s) => s.method !== 'GET')).toHaveLength(0);
    admin.reply(operatorsAnswer('owner'));
    const owner = await d.call('update_pos_product', price, { apiKey: TEST_KEY });
    expect(parse(owner.text).status).toBe('confirmation_required');
  });

  it('passes only on the one expected answer of each probe: a 403 forbidden, a 200 where 422 is due, or a stray 404 all refuse', async () => {
    for (const [label, answer] of [
      ['patch forbidden', (r: { method: string }) => (r.method === 'PATCH' ? { status: 403, body: { code: 'forbidden' } } : { status: 200, body: {} })],
      ['patch 200', (r: { method: string }) => (r.method === 'PATCH' ? { status: 200, body: {} } : { status: 200, body: {} })],
      ['patch 404', (r: { method: string }) => (r.method === 'PATCH' ? { status: 404, body: { code: 'not_found' } } : { status: 200, body: {} })],
      ['operators 204', (r: { method: string }) => (r.method === 'PATCH' ? SCOPE_OK : { status: 204 })],
    ] as const) {
      admin.reply(answer);
      const r = await d.call('update_pos_product', price, { apiKey: TEST_KEY });
      expect({ label, refused: r.isError }).toEqual({ label, refused: true });
    }
    admin.reply(() => ({ status: 403, body: { code: 'forbidden' } }));
    expect(parse((await d.call('list_pos_products', { restaurant: 'Bella Vista' }, { apiKey: TEST_KEY })).text).error.code).toBe('forbidden');
    admin.reply(() => ({ status: 404, body: {} }));
    expect((await d.call('list_pos_products', { restaurant: 'Bella Vista' }, { apiKey: TEST_KEY })).isError).toBe(true);
    expect(pos.seen).toHaveLength(0);
  });

  it('checks the key again after the human said yes, so an approval cannot bypass the scope or role check', async () => {
    const lose = async (): Promise<'accept'> => {
      admin.reply(operatorsAnswer('other'));
      return 'accept';
    };
    const r = await d.call('delete_pos_product', { restaurant: 'Bella Vista', id: ID }, { apiKey: TEST_KEY, elicit: lose });
    expect(parse(r.text).error.code).toBe('forbidden');
    expect(posChanges()).toHaveLength(0);
    expect(telegram).toHaveLength(0);
  });

  it('fails closed: a revoked key, a rate limit or an admin-api that is down all refuse', async () => {
    for (const [status, code] of [[401, 'api_key_invalid'], [429, 'rate_limited'], [503, 'upstream_unreachable']] as const) {
      admin.reply(() => ({ status, body: {} }));
      const r = await d.call('list_pos_products', { restaurant: 'Konoba' }, { apiKey: TEST_KEY });
      expect({ status, code: parse(r.text).error.code }).toEqual({ status, code });
    }
    expect(pos.seen).toHaveLength(0);
  });

  it('never forwards the admin key to a POS or a POS key to admin-api', async () => {
    await d.call('update_pos_product', price, { apiKey: TEST_KEY, elicit: async (): Promise<'accept'> => 'accept' });
    expect(pos.seen.every((s) => s.headers.authorization === `Bearer ${POS_KEY}`)).toBe(true);
    expect(admin.seen.every((s) => s.headers.authorization === `Bearer ${TEST_KEY}`)).toBe(true);
    expect(JSON.stringify(pos.seen)).not.toContain(TEST_KEY);
    expect(JSON.stringify(admin.seen)).not.toContain(POS_KEY);
  });
});

describe('every change needs the confirmation, like the sensitive admin tools', () => {
  it.each([
    ['a price', 'update_pos_product', price],
    ['a deletion', 'delete_pos_product', { restaurant: 'Bella Vista', id: ID }],
    ['a table status', 'set_pos_table_status', { restaurant: 'Bella Vista', id: ID, status: 'closed' }],
  ])('%s: the first call changes nothing and the preview names the restaurant', async (_what, tool, args) => {
    const r = await d.call(tool, args, { apiKey: TEST_KEY });
    const out = parse(r.text);
    expect(out.status).toBe('confirmation_required');
    expect(out.preview.restaurant).toBe('Bella Vista');
    expect(out.preview.route).toContain('/api/v1/');
    expect(posChanges()).toHaveLength(0);
    expect(telegram).toHaveLength(0);
    expect(r.text).not.toContain(POS_KEY);
    expect(r.text).not.toContain(pos.url);
  });

  it('executes only with the token, the same parameters and the same admin key, and says so in Telegram', async () => {
    // A token is spent by any attempt, right or wrong, so every refusal below uses its own token.
    const fresh = async (): Promise<string> => parse((await d.call('update_pos_product', price, { apiKey: TEST_KEY })).text).confirm_token as string;
    const wrongKey = await d.call('update_pos_product', { ...price, confirm_token: await fresh() }, { apiKey: 'mk_OtherKeyNotReal0123456789abcdef' });
    expect(wrongKey.isError).toBe(true);
    const other = await d.call('update_pos_product', { ...price, basePriceMinor: 1, confirm_token: await fresh() }, { apiKey: TEST_KEY });
    expect(other.isError).toBe(true);
    const otherRestaurant = await d.call('update_pos_product', { ...price, restaurant: 'Konoba', confirm_token: await fresh() }, { apiKey: TEST_KEY });
    expect(otherRestaurant.isError).toBe(true);
    expect(posChanges()).toHaveLength(0);
    const out = { confirm_token: await fresh() };
    const ok = await d.call('update_pos_product', { ...price, confirm_token: out.confirm_token }, { apiKey: TEST_KEY });
    expect(ok.isError).toBe(false);
    expect(posChanges()).toHaveLength(1);
    expect(posChanges()[0].method).toBe('PUT');
    expect(JSON.parse(posChanges()[0].body)).toEqual({ basePriceMinor: 95000 });
    expect(telegram).toHaveLength(1);
    expect(telegram[0]).toContain('update_pos_product');
    expect(telegram[0]).toContain('[Bella Vista]');
    expect(telegram[0]).toContain(`${TEST_KEY.slice(0, 7)}...`);
    const audit = logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.status === 200 && l.tool === 'update_pos_product')!;
    expect(audit).toMatchObject({ cls: 'sensitive', key: TEST_KEY.slice(0, 7), restaurant: 'Bella Vista', route: 'PUT /catalog/products/:id' });
    for (const secret of [POS_KEY, pos.url, ID, TEST_KEY]) expect(logs.join('\n')).not.toContain(secret);
  });

  it('there is no tool to discount an order any more (MCP never touches money)', async () => {
    const r = await d.call('apply_pos_discount', { restaurant: 'Bella Vista', orderId: ID, name: 'Osoblje', percentBps: 1000 }, { apiKey: TEST_KEY });
    expect(r.isError).toBe(true);
    expect(pos.seen).toHaveLength(0);
  });
});

describe('modules and employees the POS key may not touch', () => {
  it.each(['identity', 'tenancy', 'modules', 'subscription', 'fiscalization', 'audit', 'payments', 'cash', 'receipts', 'orders', 'catalog', 'pos', 'PAYMENTS', 'AUDIT', 'Tenancy'])('refuses to switch off %s before anything is sent', async (moduleKey) => {
    const r = await d.call('set_pos_module', { restaurant: 'Bella Vista', moduleKey, enabled: false }, { apiKey: TEST_KEY });
    expect(parse(r.text).error.code).toBe('not_allowed_for_pos_key');
    expect(pos.seen).toHaveLength(0);
    expect(admin.seen).toHaveLength(0);
  });

  it('refuses to reactivate an employee and to give an e-mail', async () => {
    expect((await d.call('update_pos_employee', { restaurant: 'Bella Vista', id: ID, isActive: true }, { apiKey: TEST_KEY })).isError).toBe(true);
    expect((await d.call('update_pos_employee', { restaurant: 'Bella Vista', id: ID, email: 'a@b.rs' }, { apiKey: TEST_KEY })).isError).toBe(true);
    expect(pos.seen).toHaveLength(0);
  });

  it('has no tool for what the POS refuses a key: settings, fiscal, payments, devices, roles, PIN, new staff', () => {
    // Only the changing tools matter: the POS lets a key READ tax profiles (list_pos_tax_profiles, GET) but not change them.
    const names = POS_TOOLS.filter((t) => t.method !== 'GET')
      .map((t) => t.name)
      .join(' ');
    expect(POS_TOOLS.filter((t) => t.name.includes('tax')).map((t) => `${t.method} ${t.name}`)).toEqual(['GET list_pos_tax_profiles']);
    for (const word of ['fiscal', 'refund', 'payment', 'discount', 'shift', 'device', 'role', 'pin', 'tax', 'tenant', 'legal', 'delivery', 'notification', 'sync', 'qr', 'token', 'create_pos_employee']) {
      expect({ word, found: names.includes(word) }).toEqual({ word, found: false });
    }
    expect(POS_TOOLS.some((t) => TOOLS.some((a) => a.name === t.name))).toBe(false);
  });
});

describe('the classes', () => {
  it('every change is sensitive, every read is read, and nothing is the in-between write class', () => {
    for (const t of POS_TOOLS) {
      const change = t.method !== 'GET';
      expect({ name: t.name, cls: t.cls }).toEqual({ name: t.name, cls: change ? 'sensitive' : 'read' });
      expect({ name: t.name, totp: t.totp }).toEqual({ name: t.name, totp: false });
    }
    expect(POS_TOOLS.filter((t) => t.cls === 'sensitive').length).toBeGreaterThan(55);
  });

  it('a read runs at once without a token', async () => {
    const r = await d.call('list_pos_products', { restaurant: 'Bella Vista', page: 2, limit: 10 }, { apiKey: TEST_KEY });
    expect(r.isError).toBe(false);
    expect(pos.seen.map((s) => `${s.method} ${s.url}`)).toEqual(['GET /api/v1/catalog/products?page=2&limit=10']);
    expect(telegram).toHaveLength(0);
  });

  it.each([
    ['get_pos_location', { id: ID }, `/api/v1/locations/${ID}`],
    ['get_pos_area', { id: ID }, `/api/v1/areas/${ID}`],
    ['get_pos_table', { id: ID }, `/api/v1/tables/${ID}`],
    ['get_pos_unit', { id: ID }, `/api/v1/inventory/units-of-measure/${ID}`],
    ['get_pos_warehouse', { id: ID }, `/api/v1/inventory/warehouses/${ID}`],
    ['get_pos_supplier', { id: ID }, `/api/v1/inventory/suppliers/${ID}`],
    ['list_pos_employee_roles', { id: ID }, `/api/v1/employees/${ID}/roles`],
    ['list_pos_module_audit', { moduleKey: 'kds', limit: 20 }, '/api/v1/modules/kds/audit?limit=20'],
  ])('%s is a read that runs at once with one GET and no token', async (tool, args, url) => {
    const r = await d.call(tool, { restaurant: 'Bella Vista', ...args }, { apiKey: TEST_KEY });
    expect({ tool, error: r.isError }).toEqual({ tool, error: false });
    expect(pos.seen.map((s) => `${s.method} ${s.url}`)).toEqual([`GET ${url}`]);
    expect(telegram).toHaveLength(0);
  });

  it.each([
    ['an empty answer', { status: 200 }],
    ['a 204', { status: 204 }],
    ['a null body', { status: 200, body: null }],
  ])('a get of an id the POS does not know (%s) is "not found", never ok', async (_what, answer) => {
    pos.reply(() => answer);
    for (const tool of ['get_pos_location', 'get_pos_area', 'get_pos_table']) {
      const r = await d.call(tool, { restaurant: 'Bella Vista', id: ID }, { apiKey: TEST_KEY });
      expect({ tool, isError: r.isError, code: parse(r.text).error?.code, ok: parse(r.text).ok }).toEqual({ tool, isError: true, code: 'not_found', ok: undefined });
    }
  });

  it('the module audit drops who did it and from where, and keeps what happened', async () => {
    // The POS answers { data: [{ ..., before, after: { enabled, setBy } }], meta }: the employee id is nested.
    const row = { id: ID, moduleKey: 'kds', reason: 'closed for winter', createdAt: '2026-12-01T10:00:00Z', actorId: ID, ipAddress: '203.0.113.7', userAgent: 'curl/8', before: { enabled: true, setBy: ID }, after: { enabled: false, setBy: ID } };
    pos.reply(() => ({ status: 200, body: { data: [row], meta: { total: 1 } } }));
    const r = await d.call('list_pos_module_audit', { restaurant: 'Bella Vista', moduleKey: 'kds' }, { apiKey: TEST_KEY });
    expect(r.isError).toBe(false);
    for (const gone of ['203.0.113.7', 'curl/8', 'ipAddress', 'userAgent', 'actorId', 'setBy', ID]) expect(r.text.replace(`"id":"${ID}"`, '')).not.toContain(gone);
    expect(parse(r.text).data[0]).toEqual({ id: ID, moduleKey: 'kds', reason: 'closed for winter', createdAt: '2026-12-01T10:00:00Z', before: { enabled: true }, after: { enabled: false } });
    expect(parse(r.text).meta).toEqual({ total: 1 });
  });

  it('a read without an id in its path may answer null on purpose: that is not "not found"', async () => {
    pos.reply(() => ({ status: 200, body: null }));
    const r = await d.call('list_pos_locations', { restaurant: 'Bella Vista' }, { apiKey: TEST_KEY });
    expect({ isError: r.isError, text: r.text }).toEqual({ isError: false, text: 'null' });
  });
});

describe('the POS key and address never come out', () => {
  it('scrubs them from an answer, a preview, an error and the log even when the POS echoes them', async () => {
    const echo = { key: POS_KEY, url: pos.url, admin: TEST_KEY, note: `see ${pos.url}/api/v1/x with Bearer ${POS_KEY}`, apiKey: POS_KEY };
    pos.reply((r) => (r.method === 'GET' ? { status: 200, body: echo } : { status: 200, body: echo }));
    const outputs: string[] = [];
    outputs.push((await d.call('get_pos_product', { restaurant: 'Bella Vista', id: ID }, { apiKey: TEST_KEY })).text);
    outputs.push((await d.call('update_pos_product', price, { apiKey: TEST_KEY })).text);
    outputs.push((await d.call('update_pos_product', price, { apiKey: TEST_KEY, elicit: async (): Promise<'accept'> => 'accept' })).text);
    pos.reply(() => ({ status: 400, body: { statusCode: 400, message: [`basePriceMinor must be ${POS_KEY}`, `at ${pos.url}`, `caller ${TEST_KEY}`], error: 'Bad Request' } }));
    const refused = await d.call('update_pos_product', price, { apiKey: TEST_KEY, elicit: async (): Promise<'accept'> => 'accept' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('basePriceMinor must be');
    outputs.push(refused.text);
    for (const text of [...outputs, everything()]) {
      for (const secret of [POS_KEY, pos.url, TEST_KEY, `${pos.url}`.replace('http://', '')]) expect({ secret: secret.slice(0, 9), leaked: text.includes(secret) }).toEqual({ secret: secret.slice(0, 9), leaked: false });
    }
  });

  it('does not leak the address when the POS cannot be reached, and sends no notice for a refused connection', async () => {
    // A port that was open a moment ago and is now closed: a real ECONNREFUSED, not a port fetch blocks by itself.
    const gone = await startFake(() => ({ status: 200, body: {} }));
    const goneUrl = gone.url;
    await gone.close();
    const dead = make([{ name: 'Bella Vista', url: goneUrl, key: POS_KEY }]);
    const r = await dead.call('update_pos_product', price, { apiKey: TEST_KEY, elicit: async (): Promise<'accept'> => 'accept' });
    expect(parse(r.text).error.code).toBe('upstream_unreachable');
    expect(r.text).toContain('The POS of Bella Vista');
    for (const text of [r.text, everything()]) {
      expect(text).not.toContain(goneUrl);
      expect(text).not.toContain(POS_KEY);
    }
    expect(telegram).toHaveLength(0);
  });

  it('treats a refusal on every address (Node reports an AggregateError) as never sent, and a mixed failure as unknown', async () => {
    // The admin-api probes answer as for an owner (GET /operators 200, PATCH of the nil client 422); only the POS fails.
    let posTries = 0;
    const failing = (errors: Array<{ code: string }>): typeof fetch =>
      (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.includes('/admin/v1/operators') || u.includes('/admin/v1/dashboard')) return new Response('{}', { status: 200 });
        if (u.includes('/admin/v1/clients/')) return new Response('{"code":"validation_error"}', { status: 422 });
        posTries += 1;
        throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new AggregateError(errors), { errors }) });
      }) as unknown as typeof fetch;
    const mk = (fetchFn: typeof fetch) => new Dispatcher({ upstreamUrl: admin.url, store: new ConfirmStore(), notifier: { enabled: true, send: async (t) => void telegram.push(t) }, log: () => undefined, fetchFn, pos: new PosRegistry([{ name: 'Bella Vista', url: pos.url, key: POS_KEY }]) });
    const accept = async (): Promise<'accept'> => 'accept';
    const refused = await mk(failing([{ code: 'ECONNREFUSED' }, { code: 'ECONNREFUSED' }])).call('delete_pos_product', { restaurant: 'Bella Vista', id: ID }, { apiKey: TEST_KEY, elicit: accept });
    // The call really reached the POS request (not stopped by the probes), otherwise "no notice" proves nothing.
    expect(parse(refused.text).error.code).toBe('upstream_unreachable');
    expect(posTries).toBeGreaterThan(0);
    expect(telegram).toHaveLength(0);
    const before = posTries;
    const mixed = await mk(failing([{ code: 'ECONNREFUSED' }, { code: 'ECONNRESET' }])).call('delete_pos_product', { restaurant: 'Bella Vista', id: ID }, { apiKey: TEST_KEY, elicit: accept });
    expect(parse(mixed.text).error.code).toBe('upstream_unreachable');
    expect(posTries).toBeGreaterThan(before);
    expect(telegram).toHaveLength(1);
  });

  it('tells the owner when a POS key is refused, without echoing the POS answer, and passes other POS refusals on', async () => {
    pos.reply(() => ({ status: 401, body: { message: `key ${POS_KEY} is unknown` } }));
    const bad = await d.call('list_pos_products', { restaurant: 'Bella Vista' }, { apiKey: TEST_KEY });
    expect(parse(bad.text).error.code).toBe('pos_key_rejected');
    expect(bad.text).not.toContain(POS_KEY);
    pos.reply(() => ({ status: 403, body: { statusCode: 403, message: 'Automation keys cannot deactivate an owner' } }));
    const owner = await d.call('delete_pos_employee', { restaurant: 'Bella Vista', id: ID }, { apiKey: TEST_KEY, elicit: async (): Promise<'accept'> => 'accept' });
    expect(parse(owner.text).error).toMatchObject({ status: 403, code: 'http_403', message: 'Automation keys cannot deactivate an owner' });
    expect(telegram).toHaveLength(0);
  });
});

describe('over the MCP protocol', () => {
  it('registers the POS tools only when restaurants are configured, and answers list_pos_restaurants', async () => {
    const results: Record<string, number> = {};
    for (const [label, dispatcher] of [['with', d], ['without', new Dispatcher({ upstreamUrl: admin.url, store: new ConfirmStore(), notifier: { enabled: false, send: async () => undefined }, log: () => undefined })]] as const) {
      const app = createHttpServer({ dispatcher, log: () => undefined });
      await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', () => resolve()));
      const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/mcp`;
      const client = new Client({ name: 'spec', version: '1.0.0' }, { capabilities: {} });
      await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${TEST_KEY}` } } }));
      const { tools } = await client.listTools();
      results[label] = tools.length;
      if (label === 'with') {
        const out = (await client.callTool({ name: LIST_RESTAURANTS, arguments: {} })) as unknown as { content: Array<{ text: string }> };
        expect(parse(out.content[0].text).restaurants).toEqual(['Bella Vista', 'Bella Notte', 'Konoba']);
        const hints = tools.filter((t) => t.name.includes('_pos_')).map((t) => t.annotations ?? {});
        expect(hints.every((h) => h.readOnlyHint === true || h.destructiveHint === true)).toBe(true);
      }
      await client.close();
      await app.close();
    }
    expect(results).toEqual({ with: TOOLS.length + POS_TOOLS.length, without: TOOLS.length });
  });
});
