import fs from 'node:fs';
import path from 'node:path';
import { z, ZodTypeAny } from 'zod';
import { ConfirmStore } from './confirm';
import { Dispatcher, assertSafePath, buildPath } from './dispatcher';
import { HOTEL_TOOLS, LIST_HOTELS } from './hotel-tools';
import { HotelFieldShape, HotelContract, HotelSource } from './hotel-source-parser';
import { HotelRegistry } from './hotel-upstreams';
import { Fake, TEST_KEY, startFake } from './test-support';
import { shapeOf } from './tools';

// Contract with the hotel API (Hotelski sistem), the same idea as pos-contract.spec.ts. CI has no hotel repository, so
// the contract is a SNAPSHOT (hotel-contract.snapshot.json) of docs/contracts/mcp-keys.md and of the services of branch
// phase-mcp-allow (PR 87): which routes a hotel key may change, which fields it may not send, which routes it may
// never touch, and the body of each open route (field, required, integer, enum). The hotel reads bodies by hand, so
// the bodies in the snapshot were written from its services. The last describe re-reads the hotel source when it is
// present (HOTEL_SOURCE_DIR, or D:/ClaudeData/hotel-readonly) and fails when the snapshot is stale.
// A new hotel write tool must get a MINIMAL entry here and a route in the snapshot, or the first tests fail.

const snapshot = JSON.parse(fs.readFileSync(path.join(__dirname, 'hotel-contract.snapshot.json'), 'utf8')) as HotelContract;

const A = '0b7e6a3c-1111-4222-8333-444455556666';
const B = '0b7e6a3c-2222-4222-8333-444455556666';
const C = '0b7e6a3c-3333-4222-8333-444455556666';
const WHO = 'Hotel Park';
const HOTEL_KEY = 'mk_HotelKeyNotReal0123456789abcdefghijk';

const MINIMAL: Record<string, Record<string, unknown>> = {
  create_hotel_unit_type: { code: 'DBL', name: { sr: 'Dvokrevetna' }, capacity: 2 },
  update_hotel_unit_type: { id: A, capacity: 3 },
  create_hotel_unit: { name: '101' },
  update_hotel_unit: { id: A, name: '102' },
  set_hotel_unit_cleanliness: { id: A, status: 'clean' },
  create_hotel_rate_plan: { code: 'STD', name: { sr: 'Standard' } },
  update_hotel_rate_plan: { id: A, discount7Pct: 5 },
  set_hotel_rate_days: { id: A, scope: { kind: 'unit_type', id: B }, from: '2027-01-01', to: '2027-01-08', priceMinor: 800000 },
  book_hotel_reservation: { source: 'phone', holder: { firstName: 'Marko', lastName: 'Markovic' }, stays: [{ unitTypeId: B, arrival: '2027-01-01', departure: '2027-01-03', adults: 2, ratePlanId: C }] },
  cancel_hotel_reservation: { id: A, version: 2 },
  assign_hotel_stay_unit: { id: A, unitId: B, version: 2 },
  update_hotel_guest: { id: A, phone: '+38160123456' },
  create_hotel_site_page: { slug: 'o-nama', title: { sr: 'O nama' } },
  update_hotel_site_page: { id: A, slug: 'o-nama', title: { sr: 'O nama' } },
  replace_hotel_site_blocks: { id: A, version: 3, blocks: [{ kind: 'text', hidden: false }] },
};

const MINIMAL_READ: Record<string, Record<string, unknown>> = {
  list_hotel_rate_days: { id: A, scope: `unit_type:${B}`, from: '2027-01-01', to: '2027-02-01' },
  get_hotel_reservation: { id: A },
  get_hotel_calendar: { from: '2027-01-01', to: '2027-01-15' },
  get_hotel_occupancy_report: { from: '2027-01-01', to: '2027-02-01' },
  get_hotel_revenue_report: { from: '2027-01-01', to: '2027-02-01', granularity: 'month' },
  get_hotel_daily_report: { from: '2027-01-01', to: '2027-02-01' },
  list_hotel_booking_requests: { status: 'new' },
  list_hotel_business_days: { from: '2027-01-01', to: '2027-02-01' },
  get_hotel_closed_business_day: { day: '2027-01-05' },
  get_hotel_company: { id: A },
  get_hotel_folio: { id: A },
  list_hotel_folio_documents: { id: A },
  get_hotel_folio_document: { id: A },
  get_hotel_tourist_tax_report: { from: '2027-01-01', to: '2027-02-01', granularity: 'month' },
  list_hotel_reservation_messages: { id: A },
  get_hotel_check_out_preview: { id: A },
  get_hotel_change_dates_preview: { id: A, arrival: '2027-01-02', departure: '2027-01-04' },
  list_hotel_card_links: { id: A },
  list_hotel_ical_conflicts: { status: 'open' },
};

// The 26 read-only routes a key may GET although their path starts like something a key may never change (folio,
// companies, booking requests, messages, maintenance, legal profile). Exact routes: any write tool there still fails.
const READ_ONLY_PATHS = new Set(['/booking-requests', '/booking-requests/count', '/business-days', '/business-days/:day', '/companies', '/companies/:id', '/stays/:id/folio', '/stays/:id/folio/documents', '/folio-documents/:id', '/reports/tourist-tax', '/maintenance/issues', '/legal-profile', '/reservations/:id/messages', '/settings/business', '/settings/online', '/settings/portal', '/stays/:id/check-out-preview', '/stays/:id/change-dates-preview', '/reservations/:id/card-links', '/users', '/cleaners', '/hub/status', '/ical/conflicts', '/ical/feeds', '/pos/devices', '/site/versions']);

// The same schema the dispatcher parses with for hotel tools (dispatcher.ts: z.object(shapeOf(tool)).strict()).
const dispatcherSchema = (t: Parameters<typeof shapeOf>[0]) => z.object(shapeOf(t)).strict();
const changing = HOTEL_TOOLS.filter((t) => t.cls !== 'read');
const reading = HOTEL_TOOLS.filter((t) => t.cls === 'read' && !t.hotel?.local);
const routeOf = (t: { method: string; path: string }): string => `${t.method} ${t.path}`;
const withWho = (args: Record<string, unknown>): Record<string, unknown> => ({ hotel: WHO, ...args });
const fill = (t: { path: string }, args: Record<string, unknown>): string => t.path.replace(/:(\w+)/g, (_m, p: string) => String(args[p]));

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
// The sample object a nested field is tested with: the value itself, or the first item of an array.
const sampleOf = (minimal: Record<string, unknown>, field: string): Record<string, unknown> | undefined => {
  const v = minimal[field];
  const one = Array.isArray(v) ? v[0] : v;
  return one && typeof one === 'object' ? (one as Record<string, unknown>) : undefined;
};
const wrapSample = (minimal: Record<string, unknown>, field: string, sample: Record<string, unknown>): Record<string, unknown> => ({ ...minimal, [field]: Array.isArray(minimal[field]) ? [sample] : sample });

describe('the snapshot of the hotel contract', () => {
  it('names the hotel commit it was taken from and holds the 15 open routes', () => {
    expect(snapshot.source.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(Object.keys(snapshot.open)).toHaveLength(15);
    expect(Object.keys(snapshot.bodies).sort()).toEqual(Object.keys(snapshot.open).sort());
  });

  it('holds no open route that is also rejected, and lists the routes that make and revoke keys among the rejected', () => {
    expect(Object.keys(snapshot.open).filter((r) => snapshot.rejected.includes(r))).toEqual([]);
    expect(snapshot.rejected).toContain('POST /mcp-keys');
    expect(snapshot.rejected).toContain('POST /documents/:id/sef');
  });
});

describe('hotel tools and routes', () => {
  it('every write tool has a MINIMAL entry and the other way round', () => {
    expect(Object.keys(MINIMAL).sort()).toEqual(changing.map((t) => t.name).sort());
  });

  it('the write tools are exactly the open routes: one tool each, none for any other route', () => {
    expect(changing.map(routeOf).sort()).toEqual(Object.keys(snapshot.open).sort());
  });

  it('no tool uses a route the hotel refuses to a key', () => {
    for (const t of HOTEL_TOOLS.filter((x) => !x.hotel?.local)) expect({ route: routeOf(t), rejected: snapshot.rejected.includes(routeOf(t)) }).toEqual({ route: routeOf(t), rejected: false });
  });

  it('every read tool reads a GET route of the snapshot, and every snapshot GET has a tool', () => {
    expect(reading.map(routeOf).sort()).toEqual([...snapshot.gets].sort());
  });

  it('the GET route read for a preview is one of the readable routes', () => {
    for (const t of HOTEL_TOOLS.filter((x) => x.before)) expect({ name: t.name, before: snapshot.gets.includes(`GET ${t.before}`) }).toEqual({ name: t.name, before: true });
  });

  it('has no tool for what a key can never or not yet do: payments, check-in or out, publishing, settings, keys, users, links', () => {
    const forbidden = ['/auth', '/setup', '/licence', '/users', '/mcp-keys', '/settings', '/stays', '/folio', '/folio-lines', '/payments', '/documents', '/gallery', '/cleaners', '/hub', '/ical', '/pos', '/legal-profile', '/companies', '/booking-requests', '/messages', '/maintenance', '/housekeeping/tasks', '/site/publish', '/site/rollback', '/site/settings', '/reservations/quote', '/business-day/close', '/public'];
    for (const t of HOTEL_TOOLS.filter((x) => !x.hotel?.local)) {
      const readOnly = (t.cls === 'read' && t.method === 'GET' && READ_ONLY_PATHS.has(t.path)) || routeOf(t) === 'POST /stays/:id/assign-unit';
      expect({ name: t.name, bad: !readOnly && forbidden.some((f) => t.path === f || t.path.startsWith(`${f}/`)) }).toEqual({ name: t.name, bad: false });
      expect({ name: t.name, method: t.method === 'DELETE' }).toEqual({ name: t.name, method: false });
      expect({ name: t.name, bad: /\/blocks$/.test(t.path) && !t.path.startsWith('/site/pages/') }).toEqual({ name: t.name, bad: false });
      expect({ name: t.name, bad: !(t.cls === 'read' && /-preview$/.test(t.path)) && /\/(company|card-link|portal-link|check-in|check-out|change-dates|move-unit|publish)\b/.test(t.path) }).toEqual({ name: t.name, bad: false });
    }
    // Room assignment is the only stay route a key may change; the rest stay closed (money, guest in the house).
    expect(changing.map(routeOf).filter((r) => r.includes(' /stays'))).toEqual(['POST /stays/:id/assign-unit']);
    for (const p of ['/stays/x/move-unit', '/stays/x/change-dates', '/stays/x/check-out', '/stays/x/assign-unit/extra']) {
      for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) expect({ p, m, refused: (() => { try { assertSafePath(p, 'hotel', m); return false; } catch { return true; } })() }).toEqual({ p, m, refused: true });
    }
    // assign-unit takes POST only.
    for (const m of ['GET', 'PUT', 'PATCH', 'DELETE']) expect(() => assertSafePath('/stays/x/assign-unit', 'hotel', m)).toThrow('path_not_allowed');
    // The only reservation route that changes anything is booking and cancelling.
    expect(changing.map(routeOf).filter((r) => r.includes(' /reservations'))).toEqual(['POST /reservations', 'POST /reservations/:id/cancel']);
  });

  it('every tool path passes the dispatcher hotel check, and the hotel check refuses everything else', () => {
    for (const t of HOTEL_TOOLS.filter((x) => !x.hotel?.local)) {
      const filled = Object.fromEntries(t.pathParams.map((p) => [p, A]));
      expect(() => assertSafePath(buildPath(t, filled), 'hotel', t.method)).not.toThrow();
      expect(buildPath(t, filled).startsWith('/admin/v1') || buildPath(t, filled).startsWith('/api/v1')).toBe(false);
    }
    for (const p of ['/auth/login', '/mcp-keys', '/users/x', '/licence', '/licence/details', '/settings/online/rotate-key', '/site/publish', '/site/rollback', '/site/settings', '/stays/x/check-in', '/stays/x/folio/payments', '/units/x/blocks', '/reservations/x/company', '/reservations/x/card-link', '/reservations/x/card-links/y', '/gallery/photos', '/hub/pair', '/admin/v1/dashboard', '/api/v1/catalog/products', '/unit-types/../auth/login', '/stays/x/folio/payments', '/companies/x/archive', '/booking-requests/x/accept', '/legal-profile/x', '/reservations/x/messages/send', '/reservations/a/b/c']) {
      for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) expect({ p, m, refused: (() => { try { assertSafePath(p, 'hotel', m); return false; } catch { return true; } })() }).toEqual({ p, m, refused: true });
    }
  });

  it('a path is bound to its method: a path read with GET refuses POST, PUT, PATCH and DELETE, and only the methods of its tools pass', () => {
    const tools = HOTEL_TOOLS.filter((x) => !x.hotel?.local);
    const pathOf = (t: (typeof tools)[number]) => buildPath(t, Object.fromEntries(t.pathParams.map((p) => [p, A])));
    for (const t of tools) {
      const allowed = tools.filter((x) => pathOf(x) === pathOf(t)).map((x) => x.method);
      for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        expect({ tool: t.name, m, ok: (() => { try { assertSafePath(pathOf(t), 'hotel', m); return true; } catch { return false; } })() }).toEqual({ tool: t.name, m, ok: allowed.includes(m as typeof t.method) });
      }
      expect(() => assertSafePath(pathOf(t), 'hotel')).toThrow();
    }
    for (const t of reading.filter((x) => READ_ONLY_PATHS.has(x.path))) {
      for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) expect(() => assertSafePath(pathOf(t), 'hotel', m)).toThrow('path_not_allowed');
      expect(() => assertSafePath(pathOf(t), 'hotel', 'GET')).not.toThrow();
    }
  });

  it('a hotel path is never accepted without the hotel flag, so admin-api is never asked for one', () => {
    for (const p of ['/unit-types', '/units/x', '/site/pages']) expect(() => assertSafePath(p)).toThrow();
  });
});

describe('what each hotel tool sends fits what the hotel accepts', () => {
  it.each(changing.map((t) => [t.name] as [string]))('%s: body fields, required fields, integers and enums follow the hotel source', (name) => {
    const t = changing.find((x) => x.name === name)!;
    const body = snapshot.bodies[routeOf(t)];
    const shape = dispatcherSchema(t);
    const minimal = withWho(MINIMAL[name]);
    expect({ name, ok: shape.safeParse(minimal).success }).toEqual({ name, ok: true });
    const closed = snapshot.closedFields[routeOf(t)] ?? [];
    const sent = t.body;
    const known = Object.keys(body.fields);
    for (const f of sent) {
      expect({ name, field: f, knownToHotel: known.includes(f) }).toEqual({ name, field: f, knownToHotel: true });
      expect({ name, field: f, closedToKeys: closed.includes(f) }).toEqual({ name, field: f, closedToKeys: false });
    }
    for (const f of closed) expect({ name, field: f, accepted: shape.safeParse({ ...minimal, [f]: 'x' }).success }).toEqual({ name, field: f, accepted: false });
    for (const [f, fs] of Object.entries(body.fields) as Array<[string, HotelFieldShape]>) {
      if (fs.keyClosed) continue;
      if (!fs.optional) {
        expect({ name, field: f, covered: sent.includes(f) }).toEqual({ name, field: f, covered: true });
        const { [f]: _gone, ...rest } = minimal;
        expect({ name, missing: f, accepted: shape.safeParse(rest).success }).toEqual({ name, missing: f, accepted: false });
      }
      if (fs.int) {
        for (const bad of ['100', 1.5]) expect({ name, field: f, bad, accepted: shape.safeParse({ ...minimal, [f]: bad }).success }).toEqual({ name, field: f, bad, accepted: false });
      }
      if (fs.enum) {
        for (const v of fs.enum) expect({ name, f, v, ok: shape.safeParse({ ...minimal, [f]: v }).success }).toEqual({ name, f, v, ok: true });
        expect({ name, f, ok: shape.safeParse({ ...minimal, [f]: 'bogus' }).success }).toEqual({ name, f, ok: false });
      }
      if (fs.nested) {
        const toolKeys = keysOf(shapeOf(t)[f]);
        for (const k of toolKeys) expect({ name, field: f, nested: k, knownToHotel: k in fs.nested }).toEqual({ name, field: f, nested: k, knownToHotel: true });
        const sample = sampleOf(minimal, f);
        if (sample) {
          for (const [k, nf] of Object.entries(fs.nested)) {
            if (!nf.optional) {
              const { [k]: _gone, ...rest } = sample;
              expect({ name, field: f, nestedRequired: k, accepted: shape.safeParse(wrapSample(minimal, f, rest)).success }).toEqual({ name, field: f, nestedRequired: k, accepted: false });
            }
            if (nf.int && k in sample) {
              for (const bad of ['2', 1.5]) expect({ name, field: f, nested: k, bad, accepted: shape.safeParse(wrapSample(minimal, f, { ...sample, [k]: bad })).success }).toEqual({ name, field: f, nested: k, bad, accepted: false });
            }
            if (nf.enum) {
              for (const v of nf.enum) expect({ name, f, k, v, ok: shape.safeParse(wrapSample(minimal, f, { ...sample, [k]: v })).success }).toEqual({ name, f, k, v, ok: true });
              expect({ name, f, k, ok: shape.safeParse(wrapSample(minimal, f, { ...sample, [k]: 'bogus' })).success }).toEqual({ name, f, k, ok: false });
            }
          }
          // A nested object is strict too, except a website block: the hotel checks the rest of a block by its kind.
          expect({ name, field: f, unknownKey: shape.safeParse(wrapSample(minimal, f, { ...sample, surprise: 1 })).success && f !== 'blocks' }).toEqual({ name, field: f, unknownKey: false });
        }
      }
    }
  });

  it('a price is a whole number of para: a fraction or a string is refused, zero and a large integer are not', () => {
    const t = changing.find((x) => x.name === 'set_hotel_rate_days')!;
    const shape = dispatcherSchema(t);
    const base = withWho(MINIMAL.set_hotel_rate_days);
    for (const bad of [800000.5, '800000', -1, Number.MAX_SAFE_INTEGER + 2]) expect({ bad, ok: shape.safeParse({ ...base, priceMinor: bad }).success }).toEqual({ bad, ok: false });
    for (const good of [0, 1, 800000, Number.MAX_SAFE_INTEGER]) expect({ good, ok: shape.safeParse({ ...base, priceMinor: good }).success }).toEqual({ good, ok: true });
  });

  it('a booking cannot carry a company or a guarantee, a rate plan cannot change its board, a guest cannot change the e-mail', () => {
    const book = dispatcherSchema(changing.find((x) => x.name === 'book_hotel_reservation')!);
    const fieldsOf = (n: string): string[] => Object.keys(shapeOf(changing.find((x) => x.name === n)!));
    for (const [n, f] of [['book_hotel_reservation', 'companyId'], ['book_hotel_reservation', 'guarantee'], ['update_hotel_rate_plan', 'board'], ['update_hotel_guest', 'email']]) expect({ n, f, inSchema: fieldsOf(n).includes(f) }).toEqual({ n, f, inSchema: false });
    for (const f of ['companyId', 'guarantee']) expect(book.safeParse({ ...withWho(MINIMAL.book_hotel_reservation), [f]: f === 'companyId' ? A : 'card_link' }).success).toBe(false);
    expect(dispatcherSchema(changing.find((x) => x.name === 'update_hotel_rate_plan')!).safeParse(withWho({ id: A, board: 'FB' })).success).toBe(false);
    expect(dispatcherSchema(changing.find((x) => x.name === 'update_hotel_guest')!).safeParse(withWho({ id: A, email: 'a@b.rs' })).success).toBe(false);
    // The board is still a field when a plan is created: the hotel closes it only on PATCH.
    expect(Object.keys(shapeOf(changing.find((x) => x.name === 'create_hotel_rate_plan')!))).toContain('board');
  });

  describe('through the dispatcher, with the hotel key and the caller admin key apart', () => {
    let admin: Fake;
    let hotel: Fake;
    let d: Dispatcher;

    beforeEach(async () => {
      // The probe PATCH ends in 422 when the admin key holds the scope, exactly as admin-api answers.
      admin = await startFake((r) => (r.method === 'PATCH' ? { status: 422, body: { code: 'unprocessable' } } : { status: 200, body: {} }));
      hotel = await startFake(() => ({ status: 200, body: { id: A, number: 'R-1', status: 'confirmed', version: 2, totalMinor: 100 } }));
      d = new Dispatcher({
        upstreamUrl: admin.url,
        store: new ConfirmStore(),
        notifier: { enabled: false, send: async () => undefined },
        log: () => undefined,
        hotels: new HotelRegistry([{ name: WHO, url: hotel.url, key: HOTEL_KEY }]),
      });
    });
    afterEach(async () => {
      await admin.close();
      await hotel.close();
    });

    it.each(changing.map((t) => [t.name] as [string]))('%s: a minimal call sends one request of the right verb, path and body', async (name) => {
      const t = changing.find((x) => x.name === name)!;
      const first = await d.call(name, withWho(MINIMAL[name]), { apiKey: TEST_KEY });
      expect({ name, status: JSON.parse(first.text).status }).toEqual({ name, status: 'confirmation_required' });
      expect(hotel.seen).toHaveLength(hotel.seen.filter((s) => s.method === 'GET').length);
      const r = await d.call(name, withWho(MINIMAL[name]), { apiKey: TEST_KEY, elicit: async (): Promise<'accept'> => 'accept' });
      expect({ name, error: r.isError ? r.text : null }).toEqual({ name, error: null });
      const sent = hotel.seen.filter((s) => s.method !== 'GET');
      expect({ name, requests: sent.length }).toEqual({ name, requests: 1 });
      expect({ name, method: sent[0].method, path: sent[0].url }).toEqual({ name, method: t.method, path: fill(t, MINIMAL[name]) });
      expect(sent[0].headers.authorization).toBe(`Bearer ${HOTEL_KEY}`);
      expect(sent[0].headers['content-type']).toBe('application/json');
      const body = JSON.parse(sent[0].body) as Record<string, unknown>;
      const allowed = snapshot.bodies[routeOf(t)].fields;
      for (const f of Object.keys(body)) expect({ name, field: f, accepted: f in allowed && !allowed[f].keyClosed }).toEqual({ name, field: f, accepted: true });
      expect(Object.keys(body)).not.toEqual(expect.arrayContaining(['hotel']));
      expect(Object.keys(body)).not.toEqual(expect.arrayContaining(['confirm_token']));
      // Every field the caller gave that is not part of the path reached the hotel unchanged.
      for (const [k, v] of Object.entries(MINIMAL[name])) if (!t.pathParams.includes(k)) expect({ name, k, v: body[k] }).toEqual({ name, k, v });
    });

    it.each(reading.map((t) => [t.name] as [string]))('%s: a read sends one GET to the right path and query', async (name) => {
      const t = reading.find((x) => x.name === name)!;
      const args = MINIMAL_READ[name] ?? {};
      const r = await d.call(name, withWho(args), { apiKey: TEST_KEY });
      expect({ name, error: r.isError ? r.text : null }).toEqual({ name, error: null });
      expect(hotel.seen).toHaveLength(1);
      const [route, query = ''] = hotel.seen[0].url.split('?');
      expect({ name, method: hotel.seen[0].method, route }).toEqual({ name, method: 'GET', route: fill(t, args) });
      expect([...new URLSearchParams(query).keys()].sort()).toEqual(Object.keys(args).filter((k) => !t.pathParams.includes(k)).sort());
      expect(hotel.seen[0].headers.authorization).toBe(`Bearer ${HOTEL_KEY}`);
    });
  });
});

describe('the snapshot against the hotel source, when it is available', () => {
  const dir = process.env.HOTEL_SOURCE_DIR ?? 'D:/ClaudeData/hotel-readonly';
  const here = fs.existsSync(path.join(dir, 'docs', 'contracts', 'mcp-keys.md')) && fs.existsSync(path.join(dir, 'apps', 'hotel-api', 'src'));
  const test = here ? it : it.skip;
  const source = (): HotelSource => new HotelSource(dir);

  test('the write-open table of the contract is the snapshot', () => {
    expect(source().docOpen()).toEqual(snapshot.open);
  });

  test('the controllers mark exactly those routes @AllowApiKey, and none of them is rejected', () => {
    const s = source();
    const routes = s.controllerRoutes();
    expect(routes.filter((r) => r.allow).map((r) => r.route).sort()).toEqual(Object.keys(snapshot.open).sort());
    expect(s.allowDecorators()).toBe(Object.keys(snapshot.open).length);
    expect(routes.filter((r) => r.allow && r.reject)).toEqual([]);
    expect(routes.filter((r) => r.allow && snapshot.rejected.includes(r.route))).toEqual([]);
  });

  test('the fields a key may not send are those of the snapshot', () => {
    const closed: Record<string, string[]> = {};
    for (const r of source().controllerRoutes()) if (r.allow && r.closedFields.length > 0) closed[r.route] = [...r.closedFields].sort();
    expect(closed).toEqual(Object.fromEntries(Object.entries(snapshot.closedFields).map(([k, v]) => [k, [...v].sort()])));
  });

  test('the rejected table of the contract is the snapshot, and the controllers reject every one of its routes', () => {
    const s = source();
    expect([...s.docRejected()].sort()).toEqual([...snapshot.rejected].sort());
    const known = new Map(s.controllerRoutes().map((r) => [r.route, r]));
    // A route the controllers no longer have is only a stale line of the document; one they have must not be open.
    for (const route of snapshot.rejected) expect({ route, open: known.get(route)?.allow ?? false }).toEqual({ route, open: false });
  });

  test('every GET route a tool reads exists in the hotel and in the read-ok table', () => {
    const s = source();
    const gets = new Set(s.controllerRoutes().map((r) => r.route));
    const readOk = new Set(s.docReadOk());
    for (const route of snapshot.gets) expect({ route, controller: gets.has(route), documented: readOk.has(route) }).toEqual({ route, controller: true, documented: true });
  });

  test('every field and enum of the snapshot bodies still exists in the services', () => {
    const s = source();
    for (const [route, body] of Object.entries(snapshot.bodies)) {
      const text = s.read(body.from);
      const walkFields = (fields: Record<string, HotelFieldShape>, where: string): void => {
        for (const [f, fs] of Object.entries(fields)) {
          expect({ route, where, field: f, inSource: new RegExp(`\\b${f}\\b`).test(text) }).toEqual({ route, where, field: f, inSource: true });
          if (fs.enumFrom) {
            const [file, name] = fs.enumFrom.split('#');
            expect({ route, field: f, enum: s.constArray(name, file) }).toEqual({ route, field: f, enum: fs.enum });
          }
          if (fs.nested) walkFields(fs.nested, `${where}${f}.`);
        }
      };
      walkFields(body.fields, '');
    }
  });
});

it('list_hotels takes no hotel and is a local read', () => {
  const t = HOTEL_TOOLS.find((x) => x.name === LIST_HOTELS)!;
  expect(t.cls).toBe('read');
  expect(Object.keys(shapeOf(t))).toEqual([]);
});
