import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ConfirmStore } from './confirm';
import { Dispatcher } from './dispatcher';
import { HotelRegistry } from './hotel-upstreams';
import { PosRegistry } from './pos-upstreams';
import { RunningServer, createHttpServer } from './server';
import { Fake, TEST_KEY, startFake } from './test-support';

// The REAL MCP server, over HTTP. The SDK used to strip a field the tool schema did not list before the callback ran,
// so the dispatcher's strict check never saw it and the field was silently lost (a company or a guarantee on a hotel
// booking, an e-mail on a guest, a typo on any tool). Now the field must come back as invalid_arguments.

const KEY = 'mk_PosHotelKeyNotReal0123456789abcdefgh';
const ID = '0b7e6a3c-1111-4222-8333-444455556666';
const BOOK = { hotel: 'Hotel Park', source: 'phone', holder: { firstName: 'Ana', lastName: 'Anic' }, stays: [{ unitId: ID, arrival: '2027-01-01', departure: '2027-01-03', adults: 2, ratePlanId: ID }] };

let admin: Fake;
let hotel: Fake;
let pos: Fake;
let app: RunningServer;
let client: Client;

type Out = { isError?: boolean; content: Array<{ text: string }> };
// The SDK may answer its own validation failure either as an isError result or as a protocol error; both count as refused.
const call = async (name: string, args: Record<string, unknown>): Promise<Out> => {
  try {
    return (await client.callTool({ name, arguments: args })) as unknown as Out;
  } catch (e) {
    return { isError: true, content: [{ text: e instanceof Error ? e.message : String(e) }] };
  }
};

beforeAll(async () => {
  admin = await startFake((r) => (r.method === 'PATCH' ? { status: 422, body: { code: 'unprocessable' } } : { status: 200, body: {} }));
  hotel = await startFake(() => ({ status: 200, body: {} }));
  pos = await startFake(() => ({ status: 200, body: {} }));
  const dispatcher = new Dispatcher({
    upstreamUrl: admin.url,
    store: new ConfirmStore(),
    notifier: { enabled: false, send: async () => undefined },
    log: () => undefined,
    pos: new PosRegistry([{ name: 'Bella', url: pos.url, key: KEY }]),
    hotels: new HotelRegistry([{ name: 'Hotel Park', url: hotel.url, key: KEY }]),
  });
  app = createHttpServer({ dispatcher, log: () => undefined });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', () => resolve()));
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/mcp`;
  client = new Client({ name: 'spec', version: '1.0.0' }, { capabilities: {} });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${TEST_KEY}` } } }));
});

afterAll(async () => {
  await client.close();
  await app.close();
  await Promise.all([admin.close(), hotel.close(), pos.close()]);
});

beforeEach(() => {
  for (const f of [admin, hotel, pos]) f.seen.length = 0;
});

describe('a field the tool does not know is refused over the MCP protocol, never dropped', () => {
  it.each([
    ['an admin tool', 'list_clients', { bogus: 1 }, 'bogus'],
    ['a POS tool', 'list_pos_categories', { restaurant: 'Bella', companyId: ID }, 'companyId'],
    ['a hotel read', 'list_hotel_units', { hotel: 'Hotel Park', email: 'x@y.rs' }, 'email'],
    ['a hotel booking with a company', 'book_hotel_reservation', { ...BOOK, companyId: ID }, 'companyId'],
    ['a hotel booking with a guarantee', 'book_hotel_reservation', { ...BOOK, guarantee: 'card_link' }, 'guarantee'],
    ['a hotel guest with an e-mail', 'update_hotel_guest', { hotel: 'Hotel Park', id: ID, email: 'x@y.rs' }, 'email'],
    ['a hotel rate plan with a board', 'update_hotel_rate_plan', { hotel: 'Hotel Park', id: ID, board: 'FB' }, 'board'],
  ] as Array<[string, string, Record<string, unknown>, string]>)('%s', async (_what, tool, args, field) => {
    const r = await call(tool, args);
    const body = JSON.parse(r.content[0].text) as { error?: { code?: string; message?: string } };
    expect({ tool, error: body.error?.code }).toEqual({ tool, error: 'invalid_arguments' });
    expect(body.error?.message).toContain(field);
    expect(r.isError).toBe(true);
    expect(admin.seen).toHaveLength(0);
    expect(hotel.seen).toHaveLength(0);
    expect(pos.seen).toHaveLength(0);
  });

  // A misspelt key inside a list item must not be dropped (a price would land on the product). The SDK parses the input
  // against the tool schema before our dispatcher runs, so for nested objects it answers first, with plain text
  // ("MCP error -32602: Input validation error: ... Unrecognized key(s) in object: 'x'"), not our JSON. Either way the
  // call is refused, names the field, and nothing goes upstream.
  it.each([
    ['a price list item with a misspelt variantId', 'upsert_pos_price_list', { restaurant: 'Bella', code: 'main', name: 'Main', items: [{ productId: ID, varientId: ID, priceMinor: 500 }] }, 'varientId'],
    ['a modifier group modifier', 'create_pos_modifier_group', { restaurant: 'Bella', code: 'g', name: 'G', modifiers: [{ name: 'Extra', priceDeltMinor: 50 }] }, 'priceDeltMinor'],
    ['a recipe ingredient', 'set_pos_product_ingredients', { restaurant: 'Bella', id: ID, ingredients: [{ ingredientId: ID, quantiti: 2 }] }, 'quantiti'],
    ['a purchase order line', 'create_pos_purchase_order', { restaurant: 'Bella', lines: [{ inventoryProductId: ID, quantity: 1, unitCostMinor: 10, unitPrice: 10 }] }, 'unitPrice'],
    ['a payment allocation', 'create_payment', { clientId: 'c1', currency: 'RSD', receivedOn: '2027-01-01', allocations: [{ invoiceId: 'i1', amountMinor: 100, amont: 1 }] }, 'amont'],
    ['a bank line allocation', 'post_bank_line', { id: ID, lineId: ID, clientId: 'c1', allocations: [{ invoiceId: 'i1', amountMinor: 100, invoiceNo: 'x' }] }, 'invoiceNo'],
  ] as Array<[string, string, Record<string, unknown>, string]>)('nested: %s', async (_what, tool, args, field) => {
    const r = await call(tool, args);
    const text = r.content[0].text;
    expect(r.isError).toBe(true);
    expect(text).toContain(field);
    expect(text).toMatch(/Unrecognized key|invalid_arguments/);
    expect(admin.seen).toHaveLength(0);
    expect(hotel.seen).toHaveLength(0);
    expect(pos.seen).toHaveLength(0);
  });

  it('still takes a valid call and still enforces required fields and types', async () => {
    const ok = await call('list_hotel_units', { hotel: 'Hotel Park' });
    expect(ok.isError).toBeFalsy();
    expect(hotel.seen).toHaveLength(1);
    const missing = await call('cancel_hotel_reservation', { hotel: 'Hotel Park', id: ID });
    expect(missing.isError).toBe(true);
    const wrongType = await call('cancel_hotel_reservation', { hotel: 'Hotel Park', id: ID, version: '4' });
    expect(wrongType.isError).toBe(true);
    expect(hotel.seen).toHaveLength(1);
  });
});
