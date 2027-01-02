import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ConfirmStore } from './confirm';
import { Dispatcher, assertSafePath } from './dispatcher';
import { HOTEL_TOOLS, LIST_HOTELS } from './hotel-tools';
import { HotelRegistry } from './hotel-upstreams';
import { PosRegistry } from './pos-upstreams';
import { POS_TOOLS } from './pos-tools';
import { createHttpServer } from './server';
import { Fake, TEST_KEY, startFake } from './test-support';
import { TOOLS } from './tools';

const HOTEL_KEY = 'mk_HotelKeyNotReal0123456789abcdefghijk';
const HOTEL_KEY_2 = 'mk_HotelKeyTwoNotReal0123456789abcdefgh';
const ID = '0b7e6a3c-1111-4222-8333-444455556666';
const SCOPE_OK = { status: 422, body: { code: 'unprocessable' } };

let admin: Fake;
let hotel: Fake;
let telegram: string[];
let logs: string[];
let d: Dispatcher;

const parse = (text: string) => JSON.parse(text) as Record<string, any>;
const changes = () => hotel.seen.filter((s) => s.method !== 'GET');
const everything = () => [telegram.join('\n'), logs.join('\n')].join('\n');
const accept = async (): Promise<'accept'> => 'accept';

function make(list = [{ name: 'Hotel Park', url: hotel.url, key: HOTEL_KEY }, { name: 'Hotel Palas', url: hotel.url, key: HOTEL_KEY_2 }, { name: 'Vila Sunce', url: hotel.url, key: HOTEL_KEY_2 }]): Dispatcher {
  return new Dispatcher({
    upstreamUrl: admin.url,
    store: new ConfirmStore(),
    notifier: { enabled: true, send: async (t) => void telegram.push(t) },
    log: (l) => void logs.push(l),
    hotels: new HotelRegistry(list),
  });
}

beforeEach(async () => {
  admin = await startFake((r) => (r.method === 'PATCH' ? SCOPE_OK : { status: 200, body: {} }));
  hotel = await startFake((r) => (r.method === 'GET' ? { status: 200, body: { id: ID, number: 'R-1', status: 'confirmed', version: 4, totalMinor: 900000, holder: { firstName: 'Ana', email: 'ana.gost@example.rs' } } } : { status: 200, body: { id: ID } }));
  telegram = [];
  logs = [];
  d = make();
});
afterEach(async () => {
  await admin.close();
  await hotel.close();
});

const cancel = { hotel: 'Hotel Park', id: ID, version: 4 };

describe('which hotel a tool acts on', () => {
  it('refuses an unknown name, listing names only, and sends nothing anywhere', async () => {
    const r = await d.call('list_hotel_units', { hotel: 'Nepoznat' }, { apiKey: TEST_KEY });
    expect(r.isError).toBe(true);
    expect(parse(r.text).error.code).toBe('hotel_unknown');
    expect(r.text).toContain('Hotel Park, Hotel Palas, Vila Sunce');
    for (const secret of [HOTEL_KEY, HOTEL_KEY_2, hotel.url, 'http://']) expect(r.text).not.toContain(secret);
    expect(hotel.seen).toHaveLength(0);
  });

  it('refuses an ambiguous name and a blank or missing one', async () => {
    const amb = await d.call('list_hotel_units', { hotel: 'hotel' }, { apiKey: TEST_KEY });
    expect(parse(amb.text).error.code).toBe('hotel_ambiguous');
    expect(amb.text).toContain('Hotel Park');
    expect(amb.text).toContain('Hotel Palas');
    expect(amb.text).not.toContain('Vila Sunce');
    expect((await d.call('list_hotel_units', { hotel: '' }, { apiKey: TEST_KEY })).isError).toBe(true);
    expect((await d.call('list_hotel_units', {}, { apiKey: TEST_KEY })).isError).toBe(true);
    expect(hotel.seen).toHaveLength(0);
  });

  it('finds a hotel in any case, or by a unique part of its name, and uses ITS key', async () => {
    await d.call('list_hotel_units', { hotel: 'HOTEL park' }, { apiKey: TEST_KEY });
    await d.call('list_hotel_units', { hotel: 'sunc' }, { apiKey: TEST_KEY });
    expect(hotel.seen.map((s) => s.headers.authorization)).toEqual([`Bearer ${HOTEL_KEY}`, `Bearer ${HOTEL_KEY_2}`]);
  });

  it('a change needs the exact name: a part of a name is refused, the names are listed, nothing is sent', async () => {
    const r = await d.call('cancel_hotel_reservation', { ...cancel, hotel: 'vila' }, { apiKey: TEST_KEY });
    expect(r.isError).toBe(true);
    expect(parse(r.text).error.code).toBe('hotel_unknown');
    expect(r.text).toContain('Hotel Park, Hotel Palas, Vila Sunce');
    expect(r.text).not.toContain(HOTEL_KEY);
    expect(hotel.seen).toHaveLength(0);
  });

  it('lists names only, after checking the caller key', async () => {
    const r = await d.call(LIST_HOTELS, {}, { apiKey: TEST_KEY });
    expect(parse(r.text)).toEqual({ hotels: ['Hotel Park', 'Hotel Palas', 'Vila Sunce'] });
    expect(hotel.seen).toHaveLength(0);
    expect(admin.seen).toHaveLength(1);
    admin.reply(() => ({ status: 401, body: { code: 'api_key_invalid' } }));
    expect(parse((await d.call(LIST_HOTELS, {}, { apiKey: TEST_KEY })).text).error.code).toBe('api_key_invalid');
  });

  it('has no hotel tools at all when no list was given, also when only the POS list exists', async () => {
    for (const bare of [
      new Dispatcher({ upstreamUrl: admin.url, store: new ConfirmStore(), notifier: { enabled: false, send: async () => undefined }, log: () => undefined }),
      new Dispatcher({ upstreamUrl: admin.url, store: new ConfirmStore(), notifier: { enabled: false, send: async () => undefined }, log: () => undefined, pos: new PosRegistry([{ name: 'Bella', url: hotel.url, key: HOTEL_KEY }]) }),
    ]) {
      expect(bare.hotelsEnabled).toBe(false);
      const r = await bare.call('list_hotel_units', { hotel: 'x' }, { apiKey: TEST_KEY });
      expect(parse(r.text).error.code).toBe('hotel_not_configured');
      expect(r.text).toContain('Hotel nije podešen');
      expect(parse((await bare.call(LIST_HOTELS, {}, { apiKey: TEST_KEY })).text).error.code).toBe('hotel_not_configured');
    }
    expect(admin.seen).toHaveLength(0);
    expect(hotel.seen).toHaveLength(0);
  });

  it('a POS tool and a hotel tool never take each other\'s parameter', async () => {
    const both = new Dispatcher({ upstreamUrl: admin.url, store: new ConfirmStore(), notifier: { enabled: false, send: async () => undefined }, log: () => undefined, hotels: new HotelRegistry([{ name: 'Hotel Park', url: hotel.url, key: HOTEL_KEY }]), pos: new PosRegistry([{ name: 'Bella', url: hotel.url, key: HOTEL_KEY_2 }]) });
    expect((await both.call('list_hotel_units', { restaurant: 'Bella' }, { apiKey: TEST_KEY })).isError).toBe(true);
    expect((await both.call('list_pos_categories', { hotel: 'Hotel Park' }, { apiKey: TEST_KEY })).isError).toBe(true);
    expect(hotel.seen).toHaveLength(0);
  });
});

describe('the caller must pass their own admin key first, and be the owner for a change', () => {
  it('refuses a hotel change when the admin key lacks the sensitive scope, and sends nothing to the hotel', async () => {
    admin.reply(() => ({ status: 403, body: { code: 'scope_insufficient', message: 'x' } }));
    for (const call of [d.call('cancel_hotel_reservation', cancel, { apiKey: TEST_KEY }), d.call('cancel_hotel_reservation', { ...cancel, confirm_token: 'whatever' }, { apiKey: TEST_KEY })]) {
      const r = await call;
      expect(parse(r.text).error.code).toBe('scope_insufficient');
      expect(r.text).toContain('hotel');
    }
    expect(hotel.seen).toHaveLength(0);
  });

  it('checks the sensitive scope on a change and the read scope on a read, with the caller key', async () => {
    await d.call('list_hotel_units', { hotel: 'Vila Sunce' }, { apiKey: TEST_KEY });
    await d.call('cancel_hotel_reservation', { ...cancel, hotel: 'Vila Sunce' }, { apiKey: TEST_KEY });
    expect(admin.seen.map((s) => `${s.method} ${s.url}`)).toEqual(['GET /admin/v1/dashboard', 'GET /admin/v1/operators?limit=1', 'PATCH /admin/v1/clients/00000000-0000-4000-8000-000000000000']);
    expect(admin.seen.every((s) => s.headers.authorization === `Bearer ${TEST_KEY}`)).toBe(true);
    expect(admin.seen[2].body).toBe('{}');
  });

  // Role of the operator: only the owner holds operator.manage, so GET /operators is 200 for the owner and 403 "forbidden" for the rest.
  const operatorsAnswer = (role: 'owner' | 'other') => (r: { method: string; url: string }) => {
    if (r.url.startsWith('/admin/v1/operators')) return role === 'owner' ? { status: 200, body: { items: [] } } : { status: 403, body: { code: 'forbidden', message: 'x' } };
    return r.method === 'PATCH' ? SCOPE_OK : { status: 200, body: {} };
  };

  it('lets only the owner change a hotel: an operator with another role is refused with 403 forbidden, but may read', async () => {
    admin.reply(operatorsAnswer('other'));
    const change = await d.call('cancel_hotel_reservation', cancel, { apiKey: TEST_KEY });
    expect(parse(change.text).error).toMatchObject({ status: 403, code: 'forbidden' });
    expect(change.text).toContain('owner');
    const form = await d.call('update_hotel_guest', { hotel: 'Hotel Park', id: ID, note: 'x' }, { apiKey: TEST_KEY, elicit: accept });
    expect(parse(form.text).error.code).toBe('forbidden');
    const read = await d.call('list_hotel_units', { hotel: 'Hotel Park' }, { apiKey: TEST_KEY });
    expect(read.isError).toBe(false);
    expect(changes()).toHaveLength(0);
    admin.reply(operatorsAnswer('owner'));
    const owner = await d.call('cancel_hotel_reservation', cancel, { apiKey: TEST_KEY });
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
      const r = await d.call('cancel_hotel_reservation', cancel, { apiKey: TEST_KEY });
      expect({ label, refused: r.isError }).toEqual({ label, refused: true });
    }
    admin.reply(() => ({ status: 404, body: {} }));
    expect((await d.call('list_hotel_units', { hotel: 'Hotel Park' }, { apiKey: TEST_KEY })).isError).toBe(true);
    expect(hotel.seen).toHaveLength(0);
  });

  it('checks the key again after the human said yes, so an approval cannot bypass the scope or role check', async () => {
    const lose = async (): Promise<'accept'> => {
      admin.reply(operatorsAnswer('other'));
      return 'accept';
    };
    const r = await d.call('cancel_hotel_reservation', cancel, { apiKey: TEST_KEY, elicit: lose });
    expect(parse(r.text).error.code).toBe('forbidden');
    expect(changes()).toHaveLength(0);
    expect(telegram).toHaveLength(0);
  });

  it('fails closed: a revoked key, a rate limit or an admin-api that is down all refuse', async () => {
    for (const [status, code] of [[401, 'api_key_invalid'], [429, 'rate_limited'], [503, 'upstream_unreachable']] as const) {
      admin.reply(() => ({ status, body: {} }));
      const r = await d.call('list_hotel_units', { hotel: 'Vila Sunce' }, { apiKey: TEST_KEY });
      expect({ status, code: parse(r.text).error.code }).toEqual({ status, code });
    }
    expect(hotel.seen).toHaveLength(0);
  });

  it('shows the hotel 409 for a reservation with a payment as it is, with its code and message', async () => {
    hotel.reply((r: { method: string }) => (r.method === 'POST' ? { status: 409, body: { code: 'reservation_has_payment', message: 'The folio holds a payment; settle it at the front desk first.' } } : { status: 200, body: {} }));
    const r = await d.call('cancel_hotel_reservation', cancel, { apiKey: TEST_KEY, elicit: accept });
    expect(r.isError).toBe(true);
    expect(parse(r.text).error).toMatchObject({ status: 409, code: 'reservation_has_payment', message: 'The folio holds a payment; settle it at the front desk first.' });
  });

  it('never forwards the admin key to a hotel or a hotel key to admin-api', async () => {
    await d.call('cancel_hotel_reservation', cancel, { apiKey: TEST_KEY, elicit: accept });
    expect(hotel.seen.every((s) => s.headers.authorization === `Bearer ${HOTEL_KEY}`)).toBe(true);
    expect(admin.seen.every((s) => s.headers.authorization === `Bearer ${TEST_KEY}`)).toBe(true);
    expect(JSON.stringify(hotel.seen)).not.toContain(TEST_KEY);
    expect(JSON.stringify(admin.seen)).not.toContain(HOTEL_KEY);
  });
});

describe('every change needs the confirmation, like the sensitive admin tools', () => {
  it.each([
    ['a price', 'set_hotel_rate_days', { hotel: 'Hotel Park', id: ID, scope: { kind: 'unit_type', id: ID }, from: '2027-01-01', to: '2027-01-08', priceMinor: 800000 }],
    ['a booking', 'book_hotel_reservation', { hotel: 'Hotel Park', source: 'phone', holder: { firstName: 'Ana', lastName: 'Anic' }, stays: [{ unitId: ID, arrival: '2027-01-01', departure: '2027-01-03', adults: 2, ratePlanId: ID }] }],
    ['a cancellation', 'cancel_hotel_reservation', cancel],
    ['a room assignment', 'assign_hotel_stay_unit', { hotel: 'Hotel Park', id: ID, unitId: ID, version: 4 }],
    ['a cleanliness', 'set_hotel_unit_cleanliness', { hotel: 'Hotel Park', id: ID, status: 'inspected' }],
    ['a website page', 'create_hotel_site_page', { hotel: 'Hotel Park', slug: 'o-nama', title: { sr: 'O nama' } }],
  ])('%s: the first call changes nothing and the preview names the hotel', async (_what, tool, args) => {
    const r = await d.call(tool, args, { apiKey: TEST_KEY });
    const out = parse(r.text);
    expect(out.status).toBe('confirmation_required');
    expect(out.preview.hotel).toBe('Hotel Park');
    expect(out.preview.restaurant).toBeUndefined();
    expect(out.preview.route).toMatch(/^(POST|PUT|PATCH) \/(rate-plans|reservations|units|site|stays)(\/|$)/);
    expect(out.preview.route).not.toContain('/api/v1');
    expect(changes()).toHaveLength(0);
    expect(telegram).toHaveLength(0);
    expect(r.text).not.toContain(HOTEL_KEY);
    expect(r.text).not.toContain(hotel.url);
  });

  it('executes only with the token, the same parameters and the same admin key, and says so in Telegram', async () => {
    // A token is spent by any attempt, right or wrong, so every refusal below uses its own token.
    const fresh = async (): Promise<string> => parse((await d.call('cancel_hotel_reservation', cancel, { apiKey: TEST_KEY })).text).confirm_token as string;
    const wrongKey = await d.call('cancel_hotel_reservation', { ...cancel, confirm_token: await fresh() }, { apiKey: 'mk_OtherKeyNotReal0123456789abcdef' });
    expect(wrongKey.isError).toBe(true);
    const other = await d.call('cancel_hotel_reservation', { ...cancel, version: 5, confirm_token: await fresh() }, { apiKey: TEST_KEY });
    expect(other.isError).toBe(true);
    const otherHotel = await d.call('cancel_hotel_reservation', { ...cancel, hotel: 'Vila Sunce', confirm_token: await fresh() }, { apiKey: TEST_KEY });
    expect(otherHotel.isError).toBe(true);
    expect(changes()).toHaveLength(0);
    const ok = await d.call('cancel_hotel_reservation', { ...cancel, confirm_token: await fresh() }, { apiKey: TEST_KEY });
    expect(ok.isError).toBe(false);
    expect(changes()).toHaveLength(1);
    expect(changes()[0].method).toBe('POST');
    expect(changes()[0].url).toBe(`/reservations/${ID}/cancel`);
    expect(JSON.parse(changes()[0].body)).toEqual({ version: 4 });
    expect(telegram).toHaveLength(1);
    expect(telegram[0]).toContain('cancel_hotel_reservation');
    expect(telegram[0]).toContain('[Hotel Park]');
    expect(telegram[0]).toContain(`${TEST_KEY.slice(0, 7)}...`);
    const audit = logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.status === 200 && l.tool === 'cancel_hotel_reservation')!;
    expect(audit).toMatchObject({ cls: 'sensitive', key: TEST_KEY.slice(0, 7), hotel: 'Hotel Park', route: 'POST /reservations/:id/cancel' });
    expect(audit.restaurant).toBeUndefined();
    for (const secret of [HOTEL_KEY, hotel.url, ID, TEST_KEY]) expect(logs.join('\n')).not.toContain(secret);
    for (const secret of [HOTEL_KEY, hotel.url, ID, TEST_KEY]) expect(telegram.join('\n')).not.toContain(secret);
  });

  it('the cancel preview shows the reservation number, status and version, and the guest e-mail only in the notice', async () => {
    const out = parse((await d.call('cancel_hotel_reservation', cancel, { apiKey: TEST_KEY })).text);
    expect(out.preview.before).toEqual({ number: 'R-1', status: 'confirmed', version: 4, totalMinor: 900000 });
    expect(out.preview.notice).toContain('e-poštu o otkazivanju');
    expect(out.preview.notice).toContain('ana.gost@example.rs');
    expect(JSON.stringify({ ...out.preview, notice: '' })).not.toContain('ana.gost@example.rs');
    expect(JSON.stringify(out)).not.toContain('"holder"');
  });

  describe('the room assignment preview names the room and the booking', () => {
    const RES = '0b7e6a3c-2222-4222-8333-444455556666';
    const NEW_UNIT = '0b7e6a3c-3333-4222-8333-444455556666';
    const OLD_UNIT = '0b7e6a3c-4444-4222-8333-444455556666';
    const assign = { hotel: 'Hotel Park', id: ID, unitId: NEW_UNIT, version: 4 };
    const answers = (r: { url: string }) => {
      if (r.url === '/units') return { status: 200, body: [{ id: OLD_UNIT, name: 'Soba 101', active: true }, { id: NEW_UNIT, name: 'Soba 202', active: true }] };
      if (r.url === `/stays/${ID}/folio`) return { status: 200, body: { stayId: ID, reservationId: RES, chargesMinor: 123456, lines: [{ description: 'Noćenje', amountMinor: 123456 }] } };
      if (r.url === `/reservations/${RES}`) return { status: 200, body: { id: RES, number: 'R-77', version: 4, totalMinor: 999, holder: { firstName: 'Ana', lastName: 'Anić', email: 'ana.gost@example.rs' }, stays: [{ id: ID, unitId: OLD_UNIT, arrival: '2027-01-01', departure: '2027-01-03', totalMinor: 999 }] } };
      return { status: 404, body: {} };
    };

    it('shows the new room, the current room, the guest and the reservation number, and nothing else from the folio or the holder', async () => {
      hotel.reply(answers);
      const r = await d.call('assign_hotel_stay_unit', assign, { apiKey: TEST_KEY });
      const out = parse(r.text);
      expect(out.status).toBe('confirmation_required');
      expect(out.preview.details).toEqual({
        unit: { name: 'Soba 202', active: true },
        stay: { reservationNumber: 'R-77', guest: 'Ana Anić', arrival: '2027-01-01', departure: '2027-01-03', currentUnit: { name: 'Soba 101', active: true } },
      });
      expect(hotel.seen.every((s) => s.method === 'GET' && s.headers.authorization === `Bearer ${HOTEL_KEY}`)).toBe(true);
      for (const hidden of ['123456', 'ana.gost@example.rs', 'Noćenje']) expect(r.text).not.toContain(hidden);
      expect(changes()).toHaveLength(0);
    });

    it('says unavailable for a lookup that fails, still returns the preview, and shows no current room for an unassigned stay', async () => {
      hotel.reply((r) => (r.url === '/units' ? { status: 500, body: {} } : answers(r)));
      const out = parse((await d.call('assign_hotel_stay_unit', assign, { apiKey: TEST_KEY })).text);
      expect(out.status).toBe('confirmation_required');
      expect(out.preview.details.unit).toEqual({ unavailable: true });
      expect(out.preview.details.stay).toMatchObject({ reservationNumber: 'R-77', guest: 'Ana Anić', currentUnit: { unavailable: true } });
      hotel.reply((r) => (r.url.startsWith('/stays/') ? { status: 404, body: {} } : answers(r)));
      const gone = parse((await d.call('assign_hotel_stay_unit', assign, { apiKey: TEST_KEY })).text);
      expect(gone.preview.details.stay).toEqual({ unavailable: true });
      expect(gone.preview.details.unit).toEqual({ name: 'Soba 202', active: true });
      hotel.reply((r) => (r.url.startsWith('/reservations/') ? { status: 200, body: { number: 'R-78', holder: {}, stays: [{ id: ID, unitId: null }] } } : answers(r)));
      const free = parse((await d.call('assign_hotel_stay_unit', assign, { apiKey: TEST_KEY })).text);
      expect(free.preview.details.stay).toMatchObject({ reservationNumber: 'R-78', guest: null, currentUnit: null });
    });

    it('adds nothing to the preview of other tools', async () => {
      const out = parse((await d.call('cancel_hotel_reservation', cancel, { apiKey: TEST_KEY })).text);
      expect(out.preview.details).toBeUndefined();
      expect(hotel.seen).toHaveLength(1);
    });
  });

  it('the cancel notice says the address is unknown when the reservation cannot be read, and that nothing is sent when the guest has none', async () => {
    hotel.reply(() => ({ status: 500, body: {} }));
    const blind = parse((await d.call('cancel_hotel_reservation', cancel, { apiKey: TEST_KEY })).text);
    expect(blind.status).toBe('confirmation_required');
    expect(blind.preview.before).toEqual({ unavailable: true, status: 500 });
    expect(blind.preview.notice).toContain('adresa gosta nije poznata pre izvršenja');
    hotel.reply(() => ({ status: 200, body: { number: 'R-1', status: 'confirmed', version: 4, totalMinor: 1, holder: { email: null } } }));
    const none = parse((await d.call('cancel_hotel_reservation', cancel, { apiKey: TEST_KEY })).text);
    expect(none.preview.notice).toContain('ne šalje obaveštenje o otkazivanju nikome');
    expect(changes()).toHaveLength(0);
  });

  it('the booking notice names the address the confirmation goes to, taken from the request, or says none is sent', async () => {
    const holder = { firstName: 'Ana', lastName: 'Anic' };
    const stays = [{ unitId: ID, arrival: '2027-01-01', departure: '2027-01-03', adults: 2, ratePlanId: ID }];
    const withMail = parse((await d.call('book_hotel_reservation', { hotel: 'Hotel Park', source: 'phone', holder: { ...holder, email: 'ana.gost@example.rs' }, stays }, { apiKey: TEST_KEY })).text);
    expect(withMail.preview.notice).toContain('potvrdi rezervacije na adresu ana.gost@example.rs');
    const without = parse((await d.call('book_hotel_reservation', { hotel: 'Hotel Park', source: 'phone', holder, stays }, { apiKey: TEST_KEY })).text);
    expect(without.preview.notice).toContain('nema e-pošte gosta');
    expect(changes()).toHaveLength(0);
  });

  it('the preview of a price change reads the stored days of that scope and range as "before", and a failed read changes nothing', async () => {
    const rows = [{ day: '2027-01-01', priceMinor: 700000, closed: false }, { day: '2027-01-02', priceMinor: 700000, closed: true }];
    hotel.reply(() => ({ status: 200, body: rows }));
    const args = { hotel: 'Hotel Park', id: ID, scope: { kind: 'unit_type', id: ID }, from: '2027-01-01', to: '2027-01-03', priceMinor: 800000 };
    const out = parse((await d.call('set_hotel_rate_days', args, { apiKey: TEST_KEY })).text);
    expect(hotel.seen).toHaveLength(1);
    expect(hotel.seen[0].method).toBe('GET');
    const [route, query] = hotel.seen[0].url.split('?');
    expect(route).toBe(`/rate-plans/${ID}/days`);
    expect(Object.fromEntries(new URLSearchParams(query))).toEqual({ scope: `unit_type:${ID}`, from: '2027-01-01', to: '2027-01-03' });
    expect(out.preview.before).toMatchObject({ storedNights: 2, days: rows });
    expect(out.preview.after).toMatchObject({ priceMinor: 800000 });
    hotel.reply(() => ({ status: 503, body: {} }));
    const failed = parse((await d.call('set_hotel_rate_days', args, { apiKey: TEST_KEY })).text);
    expect(failed.status).toBe('confirmation_required');
    expect(failed.preview.before).toEqual({ unavailable: true, status: 503 });
    expect(changes()).toHaveLength(0);
  });

  it('the preview of a block replacement shows the current blocks of that page and the site version, and nothing else of the site', async () => {
    const site = {
      version: 3,
      domain: 'tajna.example.rs',
      logoPhotoId: ID,
      pages: [
        { id: ID, slug: 'o-nama', title: { sr: 'O nama' }, blocks: [{ id: ID, kind: 'text', hidden: false, title: { sr: 'Naslov' } }] },
        { id: '0b7e6a3c-9999-4222-8333-444455556666', slug: 'druga', title: {}, blocks: [{ kind: 'hero', hidden: false }] },
      ],
    };
    hotel.reply(() => ({ status: 200, body: site }));
    const args = { hotel: 'Hotel Park', id: ID, version: 3, blocks: [{ kind: 'text', hidden: false }] };
    const out = parse((await d.call('replace_hotel_site_blocks', args, { apiKey: TEST_KEY })).text);
    expect(hotel.seen[0].url).toBe('/site');
    expect(out.preview.before).toEqual({ siteVersion: 3, slug: 'o-nama', blocks: site.pages[0].blocks });
    expect(JSON.stringify(out)).not.toContain('tajna.example.rs');
    expect(JSON.stringify(out)).not.toContain('druga');
    const other = parse((await d.call('replace_hotel_site_blocks', { ...args, id: '0b7e6a3c-8888-4222-8333-444455556666' }, { apiKey: TEST_KEY })).text);
    expect(other.preview.before).toEqual({ siteVersion: 3, page: null });
    hotel.reply(() => ({ status: 500, body: {} }));
    const failed = parse((await d.call('replace_hotel_site_blocks', args, { apiKey: TEST_KEY })).text);
    expect(failed.status).toBe('confirmation_required');
    expect(failed.preview.before).toEqual({ unavailable: true, status: 500 });
    expect(changes()).toHaveLength(0);
  });

  it('the preview of a price change says what is sent, with whole numbers kept as numbers', async () => {
    const args = { hotel: 'Hotel Park', id: ID, scope: { kind: 'unit', id: ID }, from: '2027-01-01', to: '2027-01-02', priceMinor: 800000, closed: false };
    const out = parse((await d.call('set_hotel_rate_days', args, { apiKey: TEST_KEY })).text);
    expect(out.preview.after).toEqual({ scope: { kind: 'unit', id: ID }, from: '2027-01-01', to: '2027-01-02', priceMinor: 800000, closed: false });
    expect(out.preview.route).toBe(`PUT /rate-plans/${ID}/days`);
  });
});

describe('what a hotel key may not do has no tool and no way in', () => {
  it('refuses a field the hotel closes to a key before anything is sent', async () => {
    const book = { hotel: 'Hotel Park', source: 'phone', holder: { firstName: 'Ana', lastName: 'Anic' }, stays: [{ unitId: ID, arrival: '2027-01-01', departure: '2027-01-03', adults: 2, ratePlanId: ID }] };
    for (const [tool, args] of [
      ['book_hotel_reservation', { ...book, companyId: ID }],
      ['book_hotel_reservation', { ...book, guarantee: 'card_link' }],
      ['update_hotel_rate_plan', { hotel: 'Hotel Park', id: ID, board: 'FB' }],
      ['update_hotel_guest', { hotel: 'Hotel Park', id: ID, email: 'x@y.rs' }],
      ['book_hotel_reservation', { ...book, surprise: 1 }],
    ] as const) {
      const r = await d.call(tool, args, { apiKey: TEST_KEY, elicit: accept });
      expect({ tool, error: parse(r.text).error?.code }).toEqual({ tool, error: 'invalid_arguments' });
    }
    expect(hotel.seen).toHaveLength(0);
    expect(admin.seen).toHaveLength(0);
  });

  it('refuses a fraction or a string where the hotel wants a whole number, and a bad identifier in the path', async () => {
    const days = { hotel: 'Hotel Park', id: ID, scope: { kind: 'unit', id: ID }, from: '2027-01-01', to: '2027-01-02' };
    expect((await d.call('set_hotel_rate_days', { ...days, priceMinor: 80.5 }, { apiKey: TEST_KEY })).isError).toBe(true);
    expect((await d.call('set_hotel_rate_days', { ...days, priceMinor: '8000' }, { apiKey: TEST_KEY })).isError).toBe(true);
    expect((await d.call('cancel_hotel_reservation', { ...cancel, id: '../auth/login' }, { apiKey: TEST_KEY })).isError).toBe(true);
    expect((await d.call('cancel_hotel_reservation', { ...cancel, version: 0 }, { apiKey: TEST_KEY })).isError).toBe(true);
    expect(hotel.seen).toHaveLength(0);
  });

  it('has no tool that the hotel refuses to a key, and none shares a name with an admin or POS tool', () => {
    const names = HOTEL_TOOLS.filter((t) => t.method !== 'GET').map((t) => t.name).join(' ');
    for (const word of ['payment', 'folio', 'refund', 'invoice', 'sef', 'check_in', 'check_out', 'publish', 'rollback', 'delete', 'setting', 'gallery', 'company', 'token', 'key', 'user', 'licence', 'ical', 'hub', 'device', 'cleaner', 'email', 'close_day']) {
      expect({ word, found: names.includes(word) }).toEqual({ word, found: false });
    }
    expect(HOTEL_TOOLS.some((t) => TOOLS.some((a) => a.name === t.name) || POS_TOOLS.some((p) => p.name === t.name))).toBe(false);
    expect(new Set(HOTEL_TOOLS.map((t) => t.name)).size).toBe(HOTEL_TOOLS.length);
  });
});

describe('the classes', () => {
  it('every change is sensitive, every read is read, nothing is the in-between write class, and no TOTP is asked', () => {
    for (const t of HOTEL_TOOLS) {
      const change = t.method !== 'GET';
      expect({ name: t.name, cls: t.cls }).toEqual({ name: t.name, cls: change ? 'sensitive' : 'read' });
      expect({ name: t.name, totp: t.totp }).toEqual({ name: t.name, totp: false });
      expect({ name: t.name, hotel: !!t.hotel, pos: !!t.pos }).toEqual({ name: t.name, hotel: true, pos: false });
    }
    expect(HOTEL_TOOLS.filter((t) => t.cls === 'sensitive')).toHaveLength(15);
    expect(HOTEL_TOOLS.filter((t) => t.cls === 'read').length).toBeGreaterThan(10);
  });

  it('a read runs at once without a token', async () => {
    const r = await d.call('list_hotel_reservations', { hotel: 'Hotel Park', status: 'confirmed', q: 'Markovic' }, { apiKey: TEST_KEY });
    expect(r.isError).toBe(false);
    expect(hotel.seen.map((s) => `${s.method} ${s.url}`)).toEqual(['GET /reservations?status=confirmed&q=Markovic']);
    expect(telegram).toHaveLength(0);
  });
});

describe('the hotel key and address never come out', () => {
  it('scrubs them from an answer, a preview, an error and the log even when the hotel echoes them', async () => {
    const echo = { key: HOTEL_KEY, url: hotel.url, admin: TEST_KEY, note: `see ${hotel.url}/units with Bearer ${HOTEL_KEY}`, apiKey: HOTEL_KEY, number: 'R-1', version: 4, status: 'confirmed', totalMinor: 1 };
    hotel.reply(() => ({ status: 200, body: echo }));
    const outputs: string[] = [];
    outputs.push((await d.call('get_hotel_reservation', { hotel: 'Hotel Park', id: ID }, { apiKey: TEST_KEY })).text);
    outputs.push((await d.call('cancel_hotel_reservation', cancel, { apiKey: TEST_KEY })).text);
    outputs.push((await d.call('cancel_hotel_reservation', cancel, { apiKey: TEST_KEY, elicit: accept })).text);
    hotel.reply(() => ({ status: 422, body: { code: 'validation_failed', message: `Neispravna vrednost ${HOTEL_KEY} na ${hotel.url} od ${TEST_KEY}`, details: { field: 'version' } } }));
    const refused = await d.call('cancel_hotel_reservation', cancel, { apiKey: TEST_KEY, elicit: accept });
    expect(refused.isError).toBe(true);
    expect(parse(refused.text).error).toMatchObject({ status: 422, code: 'validation_failed' });
    expect(refused.text).toContain('Neispravna vrednost');
    outputs.push(refused.text);
    for (const text of [...outputs, everything()]) {
      for (const secret of [HOTEL_KEY, hotel.url, TEST_KEY, `${hotel.url}`.replace('http://', '')]) expect({ secret: secret.slice(0, 9), leaked: text.includes(secret) }).toEqual({ secret: secret.slice(0, 9), leaked: false });
    }
  });

  it('does not leak the address when the hotel cannot be reached, and sends no notice for a refused connection', async () => {
    // A port that was open a moment ago and is now closed: a real ECONNREFUSED, not a port fetch blocks by itself.
    const gone = await startFake(() => ({ status: 200, body: {} }));
    const goneUrl = gone.url;
    await gone.close();
    const dead = make([{ name: 'Hotel Park', url: goneUrl, key: HOTEL_KEY }]);
    const r = await dead.call('cancel_hotel_reservation', cancel, { apiKey: TEST_KEY, elicit: accept });
    expect(parse(r.text).error.code).toBe('upstream_unreachable');
    expect(r.text).toContain('The hotel Hotel Park');
    for (const text of [r.text, everything()]) {
      expect(text).not.toContain(goneUrl);
      expect(text).not.toContain(HOTEL_KEY);
    }
    expect(telegram).toHaveLength(0);
  });

  it('treats a refusal on every address (Node reports an AggregateError) as never sent, and a mixed failure as unknown', async () => {
    // The admin-api probes answer as for an owner (GET /operators 200, PATCH of the nil client 422); only the hotel fails.
    let tries = 0;
    const failing = (errors: Array<{ code: string }>): typeof fetch =>
      (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.includes('/admin/v1/operators') || u.includes('/admin/v1/dashboard')) return new Response('{}', { status: 200 });
        if (u.includes('/admin/v1/clients/')) return new Response('{"code":"validation_error"}', { status: 422 });
        tries += 1;
        throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new AggregateError(errors), { errors }) });
      }) as unknown as typeof fetch;
    const mk = (fetchFn: typeof fetch) => new Dispatcher({ upstreamUrl: admin.url, store: new ConfirmStore(), notifier: { enabled: true, send: async (t) => void telegram.push(t) }, log: () => undefined, fetchFn, hotels: new HotelRegistry([{ name: 'Hotel Park', url: hotel.url, key: HOTEL_KEY }]) });
    const refused = await mk(failing([{ code: 'ECONNREFUSED' }, { code: 'ECONNREFUSED' }])).call('update_hotel_guest', { hotel: 'Hotel Park', id: ID, note: 'x' }, { apiKey: TEST_KEY, elicit: accept });
    // The call really reached the hotel request (not stopped by the probes), otherwise "no notice" proves nothing.
    expect(parse(refused.text).error.code).toBe('upstream_unreachable');
    expect(tries).toBeGreaterThan(0);
    expect(telegram).toHaveLength(0);
    const before = tries;
    const mixed = await mk(failing([{ code: 'ECONNREFUSED' }, { code: 'ECONNRESET' }])).call('update_hotel_guest', { hotel: 'Hotel Park', id: ID, note: 'x' }, { apiKey: TEST_KEY, elicit: accept });
    expect(parse(mixed.text).error.code).toBe('upstream_unreachable');
    expect(tries).toBeGreaterThan(before);
    expect(telegram).toHaveLength(1);
    expect(telegram[0]).toContain('NEPOZNAT');
    expect(telegram[0]).not.toContain(hotel.url);
  });

  it('tells the owner when a hotel key is refused, without echoing the hotel answer, and passes other hotel refusals on', async () => {
    hotel.reply(() => ({ status: 401, body: { code: 'session_required', message: `key ${HOTEL_KEY} is unknown` } }));
    const bad = await d.call('list_hotel_units', { hotel: 'Hotel Park' }, { apiKey: TEST_KEY });
    expect(parse(bad.text).error.code).toBe('hotel_key_rejected');
    expect(bad.text).not.toContain(HOTEL_KEY);
    expect(bad.text).toContain('new key');
    for (const [code, message] of [['api_key_read_only', 'Ključ za čitanje ne može da menja podatke.'], ['api_key_write_closed', 'Ova ruta nije otvorena ključu.'], ['api_key_field_closed', 'Ovo polje nije dozvoljeno ključu za automatizaciju.'], ['version_conflict', 'Rezervaciju je u međuvremenu neko izmenio.']] as const) {
      hotel.reply(() => ({ status: 403, body: { code, message, details: null } }));
      const r = await d.call('cancel_hotel_reservation', cancel, { apiKey: TEST_KEY, elicit: accept });
      expect(parse(r.text).error).toMatchObject({ status: 403, code, message });
    }
    expect(telegram).toHaveLength(0);
  });
});

describe('over the MCP protocol', () => {
  it('registers the hotel tools only when hotels are configured, and answers list_hotels', async () => {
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
        const out = (await client.callTool({ name: LIST_HOTELS, arguments: {} })) as unknown as { content: Array<{ text: string }> };
        expect(parse(out.content[0].text).hotels).toEqual(['Hotel Park', 'Hotel Palas', 'Vila Sunce']);
        const hints = tools.filter((t) => HOTEL_TOOLS.some((h) => h.name === t.name)).map((t) => t.annotations ?? {});
        expect(hints).toHaveLength(HOTEL_TOOLS.length);
        expect(hints.every((h) => h.readOnlyHint === true || h.destructiveHint === true)).toBe(true);
        const hotelTool = tools.find((t) => t.name === 'cancel_hotel_reservation')!;
        expect(Object.keys(hotelTool.inputSchema.properties ?? {}).sort()).toEqual(['confirm_token', 'hotel', 'id', 'version']);
      }
      await client.close();
      await app.close();
    }
    expect(results).toEqual({ with: TOOLS.length + HOTEL_TOOLS.length, without: TOOLS.length });
  });
});

describe('list_hotel_companies has no limit at the hotel, so the answer is cut here', () => {
  it('returns the first 100 and the total, and a short list unchanged', async () => {
    const rows = Array.from({ length: 150 }, (_, i) => ({ id: `c${i}`, name: `Firma ${i}` }));
    hotel.reply(() => ({ status: 200, body: rows }));
    const big = parse((await d.call('list_hotel_companies', { hotel: 'Hotel Park' }, { apiKey: TEST_KEY })).text);
    expect({ truncated: big.truncated, total: big.total, returned: big.returned, n: big.items.length, last: big.items[99].id }).toEqual({ truncated: true, total: 150, returned: 100, n: 100, last: 'c99' });
    hotel.reply(() => ({ status: 200, body: rows.slice(0, 3) }));
    const small = await d.call('list_hotel_companies', { hotel: 'Hotel Park' }, { apiKey: TEST_KEY });
    expect(parse(small.text)).toHaveLength(3);
  });
});

describe('a read path never opens a change', () => {
  it('sends nothing to the hotel for POST, PUT or DELETE on a read path (dispatcher check)', async () => {
    for (const p of ['/companies', '/stays/x/folio', '/folio-documents/x', '/booking-requests', '/legal-profile']) {
      for (const m of ['POST', 'PUT', 'DELETE']) expect(() => assertSafePath(p, 'hotel', m)).toThrow('path_not_allowed');
    }
    expect(hotel.seen).toHaveLength(0);
  });
});

describe('a read that answers null on purpose', () => {
  it.each(['get_hotel_business_day', 'get_hotel_legal_profile', 'get_hotel_site'])('%s: "there is none" is an answer, not "not found"', async (tool) => {
    hotel.reply(() => ({ status: 200, body: null }));
    const r = await d.call(tool, { hotel: 'Hotel Park' }, { apiKey: TEST_KEY });
    expect({ tool, isError: r.isError, text: r.text }).toEqual({ tool, isError: false, text: 'null' });
  });
});
