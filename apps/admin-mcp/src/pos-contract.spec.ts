import fs from 'node:fs';
import path from 'node:path';
import { z, ZodTypeAny } from 'zod';
import { ConfirmStore } from './confirm';
import { Dispatcher, assertSafePath, buildPath } from './dispatcher';
import { LIST_RESTAURANTS, POS_TOOLS } from './pos-tools';
import { FieldShape, PosContract, PosSource } from './pos-source-parser';
import { PosRegistry } from './pos-upstreams';
import { Fake, TEST_KEY, startFake } from './test-support';
import { shapeOf } from './tools';

// Contract with the POS (cloud-api of Ugostiteljski POS), the same idea as contract.spec.ts for admin-api.
// CI has no POS repository, so the contract is a SNAPSHOT (pos-contract.snapshot.json) taken from the POS source by
// pos-source-parser.ts: which mutating routes a POS key may reach (@AllowApiKey, not @RejectApiKey) and the body of
// each (DTO class or inline type of the handler). The last describe re-reads the POS source when it is present
// (POS_SOURCE_DIR, or D:/ClaudeData/pos-readonly) and fails when the snapshot is stale; UPDATE_POS_SNAPSHOT=1 rewrites it.
// A new POS write tool must get a MINIMAL entry here and a route in the snapshot, or the first tests fail.

const SNAPSHOT_FILE = path.join(__dirname, 'pos-contract.snapshot.json');
const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8')) as PosContract;

const A = '0b7e6a3c-1111-4222-8333-444455556666';
const B = '0b7e6a3c-2222-4222-8333-444455556666';
const C = '0b7e6a3c-3333-4222-8333-444455556666';
const WHO = 'Bella Vista';
const POS_KEY = 'mk_PosKeyNotReal0123456789abcdefXYZ';

// What the POS allows a key to change (copied from the POS's own api-key-allowlist.spec.ts on purpose: when the POS
// widens it, the snapshot changes and this test fails until a person decides whether a tool is wanted).
const EXPECTED_PREFIXES = ['/catalog/', '/inventory/', '/areas', '/tables', '/roster'];
const EXPECTED_EXACT = ['POST /payments/discounts', 'PATCH /modules/:moduleKey', 'PUT /employees/:id', 'DELETE /employees/:id'];
// Reachable routes with no tool: photo upload is multipart (the tools set imageUrl instead); the discount on an order
// touches money, and the owner's rule is that MCP never touches money.
const NO_TOOL = ['POST /catalog/categories/:id/image', 'POST /catalog/products/:id/image', 'POST /payments/discounts'];

const MINIMAL: Record<string, Record<string, unknown>> = {
  create_pos_category: { code: 'PIC', name: 'Pica' },
  update_pos_category: { id: A, name: 'Pice' },
  deactivate_pos_category: { id: A },
  delete_pos_category: { id: A },
  create_pos_product: { name: 'Pizza', basePriceMinor: 90000 },
  update_pos_product: { id: A, basePriceMinor: 95000 },
  delete_pos_product: { id: A },
  add_pos_product_variant: { id: A, name: 'Velika' },
  create_pos_modifier_group: { code: 'SOS', name: 'Sosevi', modifiers: [{ name: 'Ketchup' }] },
  update_pos_modifier_group: { id: A, name: 'Sosevi' },
  delete_pos_modifier_group: { id: A },
  add_pos_modifier: { id: A, name: 'Majonez' },
  update_pos_modifier: { id: A, priceDeltaMinor: 1000 },
  delete_pos_modifier: { id: A },
  assign_pos_modifier_group: { id: A, groupId: B, displayOrder: 0 },
  unassign_pos_modifier_group: { id: A, groupId: B },
  upsert_pos_price_list: { code: 'HH', name: 'Happy hour', items: [{ productId: A, priceMinor: 500 }] },
  create_pos_unit: { code: 'kg', name: 'Kilogram', abbreviation: 'kg' },
  update_pos_unit: { id: A, name: 'Kilogram' },
  delete_pos_unit: { id: A },
  create_pos_warehouse: { name: 'Glavni', code: 'MAIN' },
  update_pos_warehouse: { id: A, name: 'Glavni' },
  set_pos_default_warehouse: { id: A },
  delete_pos_warehouse: { id: A },
  create_pos_supplier: { name: 'Dobavljac', code: 'D1' },
  update_pos_supplier: { id: A, name: 'Dobavljac' },
  delete_pos_supplier: { id: A },
  create_pos_inventory_product: { name: 'Brasno', unitOfMeasureId: A, purchasePriceMinor: 10000, defaultCostMinor: 10000 },
  update_pos_inventory_product: { id: A, purchasePriceMinor: 11000 },
  delete_pos_inventory_product: { id: A },
  set_pos_opening_balance: { id: A, warehouseId: B, quantityOnHand: 10 },
  record_pos_adjustment: { inventoryProductId: A, warehouseId: B, quantityDelta: -2, reason: 'Kalo' },
  record_pos_wastage: { inventoryProductId: A, warehouseId: B, quantityWasted: 1, reason: 'Pokvareno' },
  record_pos_transfer: { inventoryProductId: A, quantity: 1, fromWarehouseId: B, toWarehouseId: C },
  set_pos_product_ingredients: { id: A, ingredients: [{ ingredientId: B, quantity: 0.2 }] },
  create_pos_purchase_order: { lines: [{ inventoryProductId: A, quantity: 5, unitCostMinor: 10000 }] },
  update_pos_purchase_order: { id: A, note: 'Hitno' },
  delete_pos_purchase_order: { id: A },
  submit_pos_purchase_order: { id: A },
  receive_pos_purchase_order: { id: A, warehouseId: B, receivedByLine: { [C]: 5 } },
  cancel_pos_purchase_order: { id: A },
  create_pos_stock_receipt: { warehouseId: B, totalMinor: 50000 },
  post_pos_stock_receipt: { id: A },
  create_pos_stock_count: { warehouseId: B },
  start_pos_stock_count: { id: A },
  set_pos_stock_count_line: { id: A, inventoryProductId: B, countedQuantity: 4 },
  complete_pos_stock_count: { id: A },
  post_pos_stock_count: { id: A },
  create_pos_area: { locationId: A, name: 'Basta', code: 'BAS' },
  update_pos_area: { id: A, name: 'Basta' },
  delete_pos_area: { id: A },
  create_pos_table: { areaId: A, number: 1 },
  update_pos_table: { id: A, capacity: 4 },
  set_pos_table_status: { id: A, status: 'cleaning' },
  delete_pos_table: { id: A },
  create_pos_roster_entry: { locationId: A, employeeId: B, scheduledStart: '2026-01-01T08:00:00Z', scheduledEnd: '2026-01-01T16:00:00Z' },
  delete_pos_roster_entry: { id: A },
  update_pos_employee: { id: A, isActive: false },
  delete_pos_employee: { id: A },
  set_pos_module: { moduleKey: 'kds', enabled: false },
};

const changing = POS_TOOLS.filter((t) => t.cls !== 'read');
const reading = POS_TOOLS.filter((t) => t.cls === 'read' && !t.pos?.local);
const routeOf = (t: { method: string; path: string }): string => `${t.method} ${t.path}`;
const bodyOf = (t: { method: string; path: string }) => snapshot.mutations[routeOf(t)]?.body ?? null;
const withWho = (args: Record<string, unknown>): Record<string, unknown> => ({ restaurant: WHO, ...args });

function unwrap(schema: ZodTypeAny): ZodTypeAny {
  let s = schema;
  for (;;) {
    const name = (s._def as { typeName?: string }).typeName;
    if (name === 'ZodOptional' || name === 'ZodNullable' || name === 'ZodDefault') s = (s._def as { innerType: ZodTypeAny }).innerType;
    else if (name === 'ZodArray') s = (s._def as { type: ZodTypeAny }).type;
    else return s;
  }
}
const keysOf = (schema: ZodTypeAny | undefined): string[] => {
  const u = schema ? unwrap(schema) : undefined;
  return u && (u._def as { typeName?: string }).typeName === 'ZodObject' ? Object.keys((u as unknown as { shape: Record<string, unknown> }).shape) : [];
};

describe('the snapshot of the POS contract', () => {
  it('names the POS commit it was taken from and holds a real number of routes', () => {
    expect(snapshot.source.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(Object.keys(snapshot.mutations).length).toBeGreaterThan(50);
    expect(snapshot.gets.length).toBeGreaterThan(30);
  });

  it('holds only routes the POS lets a key change (nothing about settings, fiscal, payments, devices, roles, keys)', () => {
    const outside = Object.keys(snapshot.mutations).filter((id) => {
      const p = id.slice(id.indexOf(' ') + 1);
      return !EXPECTED_EXACT.includes(id) && !EXPECTED_PREFIXES.some((x) => p.startsWith(x));
    });
    expect(outside).toEqual([]);
    expect(Object.keys(snapshot.mutations)).not.toContain('POST /catalog/tax-profiles');
    expect(Object.keys(snapshot.mutations).filter((id) => id.includes('/payments') && id !== 'POST /payments/discounts')).toEqual([]);
    expect(snapshot.gets).not.toContain('GET /tables/:id/qr-token');
  });
});

describe('POS tools and routes', () => {
  it('every write tool has a MINIMAL entry and the other way round', () => {
    expect(Object.keys(MINIMAL).sort()).toEqual(changing.map((t) => t.name).sort());
  });

  it('every route a key can change has a tool, except the documented ones', () => {
    const covered = new Set([...changing.map(routeOf), ...NO_TOOL]);
    expect(Object.keys(snapshot.mutations).filter((id) => !covered.has(id))).toEqual([]);
  });

  it.each(changing.map((t) => [t.name] as [string]))('%s: its route is one a POS key may change', (name) => {
    const t = changing.find((x) => x.name === name)!;
    expect({ name, route: routeOf(t), reachable: routeOf(t) in snapshot.mutations }).toEqual({ name, route: routeOf(t), reachable: true });
  });

  it.each(reading.map((t) => [t.name] as [string]))('%s: its route exists and is readable by a key', (name) => {
    const t = reading.find((x) => x.name === name)!;
    expect({ name, route: routeOf(t), known: snapshot.gets.includes(routeOf(t)) }).toEqual({ name, route: routeOf(t), known: true });
  });

  it('the GET route read for a preview exists too', () => {
    for (const t of POS_TOOLS.filter((x) => x.before)) expect({ name: t.name, before: snapshot.gets.includes(`GET ${t.before}`) }).toEqual({ name: t.name, before: true });
  });

  it('no tool targets the areas a key can never use, and every path passes the dispatcher check', () => {
    const forbidden = ['/tenants', '/legal-entities', '/fiscal', '/devices', '/roles', '/delivery', '/auth', '/mcp-keys', '/sync', '/notifications', '/onboarding', '/internal'];
    for (const t of POS_TOOLS.filter((x) => !x.pos?.local)) {
      expect({ name: t.name, bad: forbidden.some((f) => t.path === f || t.path.startsWith(`${f}/`)) }).toEqual({ name: t.name, bad: false });
      // Owner rule: MCP never touches money (no payments, discounts, refunds, shifts, fiscal, closing a bill or a day).
      // Money is READ ONLY: a GET may read payments, cash and fiscal reports; nothing that changes them has a tool.
      expect({ name: t.name, money: t.method !== 'GET' && /^\/(payments|refunds|shifts|fiscal|cash|analytics)/.test(t.path) }).toEqual({ name: t.name, money: false });
      const filled = Object.fromEntries(t.pathParams.map((p) => [p, A]));
      expect(() => assertSafePath(buildPath(t, filled), undefined, t.method)).not.toThrow();
    }
    expect(changing.map((t) => t.path)).not.toContain('/catalog/tax-profiles');
  });

  it('the dispatcher refuses a POS path outside the POS areas', () => {
    for (const p of ['/api/v1/auth/login', '/api/v1/devices', '/api/v1/payments/methods', '/api/v1/payments/discounts', '/api/v1/payments/discounts/x', '/api/v1/mcp-keys', '/api/v1/tenants', '/api/v1/../auth']) {
      expect({ p, refused: (() => { try { assertSafePath(p); return false; } catch { return true; } })() }).toEqual({ p, refused: true });
    }
  });

  it('money and kitchen areas are open for GET only: every other method is refused, and so is a path with no method', () => {
    const readOnly = ['/api/v1/payments/methods', '/api/v1/payments/x', '/api/v1/payments/cash-sessions/x/summary', '/api/v1/analytics/sales/daily', '/api/v1/kds/board', '/api/v1/guest-requests', '/api/v1/licence/status'];
    const allowed = (p: string, m?: string) => { try { assertSafePath(p, undefined, m); return true; } catch { return false; } };
    for (const p of readOnly) {
      expect({ p, GET: allowed(p, 'GET') }).toEqual({ p, GET: true });
      for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', undefined]) expect({ p, m, allowed: allowed(p, m) }).toEqual({ p, m, allowed: false });
    }
    // Areas that stay closed even for GET: settings, devices, roles, tenants, fiscal settings, audit, shifts, keys.
    for (const p of ['/api/v1/fiscal/storno-approval-threshold', '/api/v1/devices', '/api/v1/roles', '/api/v1/tenants', '/api/v1/audit/logs', '/api/v1/shifts', '/api/v1/mcp-keys', '/api/v1/auth/me']) {
      expect({ p, GET: allowed(p, 'GET') }).toEqual({ p, GET: false });
    }
  });

  it('no POS tool changes money: no non-GET tool lives under payments, cash, analytics, kds or guest-requests', () => {
    const bad = POS_TOOLS.filter((t) => !t.pos?.local && t.method !== 'GET' && /^\/(payments|cash|analytics|kds|guest-requests|licence)(\/|$)/.test(t.path)).map((t) => t.name);
    expect(bad).toEqual([]);
  });
});

describe('what each POS tool sends fits what the POS accepts', () => {
  it.each(changing.map((t) => [t.name] as [string]))('%s: body fields, required fields, integers and enums follow the POS source', (name) => {
    const t = changing.find((x) => x.name === name)!;
    const body = bodyOf(t);
    const shape = z.object(shapeOf(t));
    const minimal = withWho(MINIMAL[name]);
    expect({ name, ok: shape.safeParse(minimal).success }).toEqual({ name, ok: true });
    const sent = [...t.body, ...Object.keys(t.fixedBody ?? {})];
    if (!body) {
      expect({ name, sent }).toEqual({ name, sent: [] });
      return;
    }
    const known = Object.keys(body.fields);
    for (const f of sent) expect({ name, field: f, knownToPos: known.includes(f) }).toEqual({ name, field: f, knownToPos: true });
    for (const [f, fs] of Object.entries(body.fields) as Array<[string, FieldShape]>) {
      if (!fs.optional) {
        expect({ name, field: f, covered: sent.includes(f) }).toEqual({ name, field: f, covered: true });
        if (!(t.fixedBody && f in t.fixedBody)) {
          const { [f]: _gone, ...rest } = minimal;
          expect({ name, missing: f, accepted: shape.safeParse(rest).success }).toEqual({ name, missing: f, accepted: false });
        }
      }
      if (fs.int && f in shapeOf(t)) {
        for (const bad of ['100', 1.5]) expect({ name, field: f, bad, accepted: shape.safeParse({ ...minimal, [f]: bad }).success }).toEqual({ name, field: f, bad, accepted: false });
      }
      if (fs.enum && f in shapeOf(t)) {
        for (const v of fs.enum) expect({ name, f, v, ok: shape.safeParse({ ...minimal, [f]: v }).success }).toEqual({ name, f, v, ok: true });
        expect({ name, f, ok: shape.safeParse({ ...minimal, [f]: 'bogus' }).success }).toEqual({ name, f, ok: false });
      }
      if (fs.nested) {
        const toolKeys = keysOf(shapeOf(t)[f]);
        for (const k of toolKeys) expect({ name, field: f, nested: k, knownToPos: k in fs.nested }).toEqual({ name, field: f, nested: k, knownToPos: true });
        const sample = (minimal[f] as unknown[] | undefined)?.[0];
        if (sample && typeof sample === 'object') {
          for (const [k, nf] of Object.entries(fs.nested)) {
            if (nf.optional) continue;
            const { [k]: _gone, ...rest } = sample as Record<string, unknown>;
            expect({ name, field: f, nestedRequired: k, accepted: shape.safeParse({ ...minimal, [f]: [rest] }).success }).toEqual({ name, field: f, nestedRequired: k, accepted: false });
          }
        }
      }
    }
  });

  it('an employee tool cannot reactivate, set an e-mail or touch the PIN or roles', () => {
    const t = changing.find((x) => x.name === 'update_pos_employee')!;
    const shape = z.object(shapeOf(t));
    expect(shape.safeParse(withWho({ id: A, isActive: true })).success).toBe(false);
    expect(Object.keys(shapeOf(t))).not.toEqual(expect.arrayContaining(['email']));
    expect(changing.map(routeOf)).not.toEqual(expect.arrayContaining(['PUT /employees/:id/pin', 'POST /employees', 'POST /employees/:id/roles']));
  });

  describe('through the dispatcher, with the restaurant POS key and the caller admin key apart', () => {
    let admin: Fake;
    let pos: Fake;
    let d: Dispatcher;

    beforeEach(async () => {
      // The probe PATCH ends in 422 when the admin key holds the scope, exactly as admin-api answers.
      admin = await startFake((r) => (r.method === 'PATCH' ? { status: 422, body: { code: 'unprocessable' } } : { status: 200, body: {} }));
      pos = await startFake(() => ({ status: 200, body: {} }));
      d = new Dispatcher({
        upstreamUrl: admin.url,
        store: new ConfirmStore(),
        notifier: { enabled: false, send: async () => undefined },
        log: () => undefined,
        pos: new PosRegistry([{ name: WHO, url: pos.url, key: POS_KEY }]),
      });
    });
    afterEach(async () => {
      await admin.close();
      await pos.close();
    });

    it.each(changing.map((t) => [t.name] as [string]))('%s: a minimal call sends one request of the right verb, path and body', async (name) => {
      const t = changing.find((x) => x.name === name)!;
      const first = await d.call(name, withWho(MINIMAL[name]), { apiKey: TEST_KEY });
      expect({ name, status: JSON.parse(first.text).status }).toEqual({ name, status: 'confirmation_required' });
      expect(pos.seen).toHaveLength(pos.seen.filter((s) => s.method === 'GET').length);
      const r = await d.call(name, withWho(MINIMAL[name]), { apiKey: TEST_KEY, elicit: async (): Promise<'accept'> => 'accept' });
      expect({ name, error: r.isError ? r.text : null }).toEqual({ name, error: null });
      const sent = pos.seen.filter((s) => s.method !== 'GET');
      expect({ name, requests: sent.length }).toEqual({ name, requests: 1 });
      const args = MINIMAL[name];
      const expectedPath = '/api/v1' + t.path.replace(/:(\w+)/g, (_m, p: string) => String(args[p]));
      expect({ name, method: sent[0].method, path: sent[0].url.split('?')[0] }).toEqual({ name, method: t.method, path: expectedPath });
      expect(sent[0].headers.authorization).toBe(`Bearer ${POS_KEY}`);
      const body = sent[0].body ? (JSON.parse(sent[0].body) as Record<string, unknown>) : undefined;
      const allowed = bodyOf(t)?.fields ?? {};
      for (const f of Object.keys(body ?? {})) expect({ name, field: f, accepted: f in allowed }).toEqual({ name, field: f, accepted: true });
      expect(Object.keys(body ?? {})).not.toEqual(expect.arrayContaining(['restaurant']));
      expect(Object.keys(body ?? {})).not.toEqual(expect.arrayContaining(['confirm_token']));
      if (t.query.length > 0) expect(sent[0].url).toContain('?displayOrder=0');
    });
  });
});

describe('the snapshot against the POS source, when it is available', () => {
  const dir = process.env.POS_SOURCE_DIR ?? 'D:/ClaudeData/pos-readonly';
  const here = fs.existsSync(path.join(dir, 'apps', 'cloud-api', 'src', 'modules'));
  const test = here ? it : it.skip;

  test('still matches (UPDATE_POS_SNAPSHOT=1 rewrites it after a person has read the difference)', () => {
    const fresh = new PosSource(dir).extract(snapshot.source);
    if (process.env.UPDATE_POS_SNAPSHOT === '1') {
      fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(fresh, null, 1) + '\n');
      return;
    }
    expect(fresh.mutations).toEqual(snapshot.mutations);
    expect(fresh.gets).toEqual(snapshot.gets);
  });
});

it('list_pos_restaurants takes no restaurant and is a local read', () => {
  const t = POS_TOOLS.find((x) => x.name === LIST_RESTAURANTS)!;
  expect(t.cls).toBe('read');
  expect(Object.keys(shapeOf(t))).toEqual([]);
});
