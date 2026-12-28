import { z, ZodTypeAny } from 'zod';
import { HOTEL_TOOLS } from './hotel-tools';
import { POS_TOOLS } from './pos-tools';
import { TOOLS, ToolDef, build } from './tools';

// Owner rule: "MCP ne sme da dira novac". No tool may charge, refund, record a payment, discount a bill or change
// the amount of a bill, folio or till. Every tool of the three tables (Admin, POS, hotel) is listed by name in
// CLASSIFIED. A new tool that is not listed fails (a human must look at it first); a changing tool whose route, input
// names or nested input names read as money must also be listed in MONEY_EXEMPT, with a reason, or it fails.
//
// What this does NOT see: what the upstream API does behind a harmless name (book_hotel_reservation prices the
// stay from the rate plan, cancel_hotel_reservation cancels what the folio holds), keys of free-form objects
// (z.record, for example limitOverrides or metadata) and the descriptions. A reviewer still reads a new tool.

type Kind = 'read' | 'no_money' | 'owner_exempt';

// read: a GET without a body. no_money: any other tool; if its route or input names read as money it must also be in
// MONEY_EXEMPT. owner_exempt: ONLY the Admin tools for plans, prices and the discount of a subscription (the owner asked for them).
const classify = (groups: Record<Kind, string[]>): Record<string, Kind> => {
  const out: Record<string, Kind> = {};
  for (const [kind, names] of Object.entries(groups) as [Kind, string[]][]) {
    for (const n of names) {
      if (n in out) throw new Error(`dvostruk unos u CLASSIFIED: ${n}`);
      out[n] = kind;
    }
  }
  return out;
};

const CLASSIFIED: Record<string, Kind> = classify({
  read: [
    // Admin
    'get_dashboard', 'get_dashboard_trends', 'list_audit_events', 'list_outbox', 'list_clients', 'get_client', 'get_client_billing_summary',
    'list_products', 'get_product', 'get_product_catalogue', 'list_plans', 'get_plan', 'list_subscriptions', 'get_subscription',
    'list_client_subscriptions', 'get_client_subscription', 'list_installations', 'get_installation', 'list_fleet', 'get_fleet_installation',
    'list_heartbeats', 'list_heartbeats_daily', 'list_silent_events', 'list_crash_reports', 'get_crash_report', 'list_releases',
    'list_release_targets', 'list_service_tokens', 'list_signing_keys', 'list_operators', 'get_operator', 'list_invoices', 'get_invoice',
    'list_credit_notes', 'get_credit_note', 'list_payments', 'get_payment', 'list_bank_imports', 'list_bank_import_lines',
    // POS
    'list_pos_restaurants', 'list_pos_categories', 'list_pos_products', 'get_pos_product', 'list_pos_modifier_groups', 'list_pos_tax_profiles',
    'list_pos_units', 'get_pos_unit', 'list_pos_warehouses', 'get_pos_warehouse', 'list_pos_suppliers', 'get_pos_supplier',
    'list_pos_inventory_products', 'get_pos_inventory_product', 'list_pos_stock_levels', 'list_pos_stock_movements', 'get_pos_reorder_report',
    'list_pos_purchase_orders', 'get_pos_purchase_order', 'list_pos_stock_receipts', 'list_pos_stock_counts', 'get_pos_stock_count',
    'list_pos_locations', 'get_pos_location', 'list_pos_areas', 'get_pos_area', 'get_pos_table', 'list_pos_tables', 'list_pos_roster',
    'list_pos_orders', 'get_pos_order', 'get_pos_order_item_balances', 'list_pos_kds_stations', 'get_pos_kds_board', 'get_pos_kds_expo',
    'list_pos_kds_items', 'list_pos_guest_requests', 'list_pos_payment_methods', 'list_pos_payments', 'get_pos_payment', 'list_pos_cash_sessions',
    'list_pos_cash_movements', 'get_pos_cash_session_summary', 'get_pos_sales_daily', 'get_pos_sales_by_item', 'get_pos_sales_by_employee',
    'get_pos_margin_by_item', 'get_pos_payments_by_method', 'get_pos_fiscal_summary', 'get_pos_kds_performance', 'get_pos_licence_status',
    'list_pos_employees', 'get_pos_employee', 'list_pos_employee_roles', 'list_pos_modules', 'list_pos_module_audit',
    // hotel
    'list_hotels', 'list_hotel_unit_types', 'list_hotel_units', 'list_hotel_rate_plans', 'list_hotel_rate_days', 'list_hotel_reservations',
    'get_hotel_reservation', 'search_hotel_guests', 'get_hotel_calendar', 'get_hotel_front_desk_board', 'get_hotel_housekeeping_board',
    'get_hotel_business_day', 'get_hotel_occupancy_report', 'get_hotel_revenue_report', 'get_hotel_daily_report', 'get_hotel_site',
    'list_hotel_booking_requests', 'get_hotel_booking_request_count', 'list_hotel_business_days', 'get_hotel_closed_business_day',
    'list_hotel_companies', 'get_hotel_company', 'get_hotel_folio', 'list_hotel_folio_documents', 'get_hotel_folio_document',
    'get_hotel_tourist_tax_report', 'list_hotel_maintenance_issues', 'get_hotel_legal_profile', 'list_hotel_reservation_messages',
    'get_hotel_business_settings', 'get_hotel_check_out_preview', 'get_hotel_change_dates_preview', 'list_hotel_card_links', 'list_hotel_users',
    'get_hotel_online_settings', 'get_hotel_portal_settings', 'list_hotel_cleaners', 'get_hotel_hub_status', 'list_hotel_ical_conflicts',
    'list_hotel_ical_feeds', 'list_hotel_pos_devices', 'list_hotel_site_versions',
  ],
  no_money: [
    // Admin. preview_subscription_rights is cls read but a POST: it only previews rights and saves nothing.
    'preview_subscription_rights', 'discard_outbox_event', 'send_test_alert', 'create_client', 'update_client', 'create_product', 'update_product',
    'create_subscription', 'update_subscription', 'set_subscription_status', 'extend_period', 'issue_owner_invite', 'create_installation_code',
    'revoke_installation', 'set_installation_channel', 'set_release_target', 'clear_release_target', 'revoke_service_token', 'rotate_signing_key',
    'revoke_signing_key', 'update_operator',
    // POS
    'create_pos_category', 'update_pos_category', 'deactivate_pos_category', 'delete_pos_category', 'delete_pos_product', 'update_pos_modifier_group',
    'delete_pos_modifier_group', 'delete_pos_modifier', 'assign_pos_modifier_group', 'unassign_pos_modifier_group', 'create_pos_unit',
    'update_pos_unit', 'delete_pos_unit', 'create_pos_warehouse', 'update_pos_warehouse', 'set_pos_default_warehouse', 'delete_pos_warehouse',
    'create_pos_supplier', 'update_pos_supplier', 'delete_pos_supplier', 'delete_pos_inventory_product', 'record_pos_adjustment',
    'record_pos_wastage', 'record_pos_transfer', 'set_pos_product_ingredients', 'update_pos_purchase_order', 'delete_pos_purchase_order',
    'submit_pos_purchase_order', 'receive_pos_purchase_order', 'cancel_pos_purchase_order', 'post_pos_stock_receipt', 'create_pos_stock_count',
    'start_pos_stock_count', 'set_pos_stock_count_line', 'complete_pos_stock_count', 'post_pos_stock_count', 'create_pos_area', 'update_pos_area',
    'delete_pos_area', 'create_pos_table', 'update_pos_table', 'set_pos_table_status', 'delete_pos_table', 'create_pos_roster_entry',
    'delete_pos_roster_entry', 'update_pos_employee', 'delete_pos_employee', 'set_pos_module',
    // POS, money-shaped (also in MONEY_EXEMPT)
    'create_pos_product', 'update_pos_product', 'add_pos_product_variant', 'create_pos_modifier_group', 'add_pos_modifier', 'update_pos_modifier',
    'upsert_pos_price_list', 'create_pos_inventory_product', 'update_pos_inventory_product', 'set_pos_opening_balance',
    'create_pos_purchase_order', 'create_pos_stock_receipt',
    // hotel
    'create_hotel_unit_type', 'update_hotel_unit_type', 'create_hotel_unit', 'update_hotel_unit', 'set_hotel_unit_cleanliness', 'book_hotel_reservation',
    'cancel_hotel_reservation', 'assign_hotel_stay_unit', 'update_hotel_guest', 'create_hotel_site_page', 'update_hotel_site_page', 'replace_hotel_site_blocks',
    // hotel, money-shaped (also in MONEY_EXEMPT)
    'create_hotel_rate_plan', 'update_hotel_rate_plan', 'set_hotel_rate_days',
  ],
  owner_exempt: ['create_plan', 'update_plan', 'set_subscription_discount'],
});

// Only these may be owner_exempt, and only from the Admin table. Adding a name here is the owner's decision.
const OWNER_EXEMPT_ALLOWED = ['create_plan', 'update_plan', 'set_subscription_discount'];

const PRICE_REASON = 'postojeći alat podešavanja cena/nabavke, ne naplata; vlasnik da potvrdi';

// A tool that changes data and reads as money, with one sentence on why it is kept. The Admin table has none:
// the owner removed every write tool for invoices, payments and the bank (invoices and payments are read only).
const MONEY_EXEMPT: Record<string, string> = {
  // POS
  create_pos_product: PRICE_REASON,
  update_pos_product: PRICE_REASON,
  add_pos_product_variant: PRICE_REASON,
  create_pos_modifier_group: PRICE_REASON,
  add_pos_modifier: PRICE_REASON,
  update_pos_modifier: PRICE_REASON,
  upsert_pos_price_list: PRICE_REASON,
  create_pos_inventory_product: PRICE_REASON,
  update_pos_inventory_product: PRICE_REASON,
  set_pos_opening_balance: PRICE_REASON,
  create_pos_purchase_order: PRICE_REASON,
  create_pos_stock_receipt: PRICE_REASON,
  // hotel
  create_hotel_rate_plan: PRICE_REASON,
  update_hotel_rate_plan: PRICE_REASON,
  set_hotel_rate_days: PRICE_REASON,
};

// shortcut: whole words only, split on case and non-letters (priceMinor is price and minor; description is not a hit).
// "tax" is left out: a tax amount carries amount or minor anyway, and taxProfileId is only a link.
const MONEY_WORDS = new Set([
  'pay', 'payment', 'paid', 'refund', 'charge', 'discount', 'price', 'amount', 'minor', 'cost', 'tip', 'fee', 'currency', 'cash', 'balance',
  'invoice', 'settle', 'settlement', 'tender', 'deposit', 'credit', 'total', 'bank',
]);

const words = (s: string): string[] =>
  s
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
const isMoneyWord = (w: string): boolean => MONEY_WORDS.has(w) || MONEY_WORDS.has(w.replace(/s$/, ''));

// Input names inside nested objects and arrays (z.record keys are free-form and are not seen).
function nestedKeys(schema: ZodTypeAny): string[] {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return nestedKeys(schema.unwrap());
  if (schema instanceof z.ZodDefault) return nestedKeys(schema.removeDefault());
  if (schema instanceof z.ZodEffects) return nestedKeys(schema.innerType());
  if (schema instanceof z.ZodArray) return nestedKeys(schema.element);
  if (schema instanceof z.ZodObject) return Object.entries(schema.shape as Record<string, ZodTypeAny>).flatMap(([k, v]) => [k, ...nestedKeys(v)]);
  return [];
}

// Where in a tool a money word shows up: name, route, query names, body names, fixed body, raw body field, nested input names.
function moneyHits(tool: ToolDef): string[] {
  const named: [string, string[]][] = [
    ['name', [tool.name]],
    ['path', [tool.path]],
    ['query', tool.query],
    ['body', tool.body],
    ['fixedBody', Object.keys(tool.fixedBody ?? {})],
    ['rawBodyField', tool.rawBodyField ? [tool.rawBodyField] : []],
    ['input', Object.entries(tool.fields).flatMap(([k, v]) => [k, ...nestedKeys(v)])],
  ];
  const hits = new Set<string>();
  for (const [where, names] of named) for (const n of names) for (const w of words(n)) if (isMoneyWord(w)) hits.add(`${where}:${w}`);
  return [...hits];
}

const isWrite = (t: ToolDef): boolean => t.method !== 'GET' || t.cls !== 'read';

// The whole check for one tool; the real tables and the negative controls go through the same function.
function checkTool(tool: ToolDef, kind: Kind | undefined, exempt: Record<string, string>, isAdmin: boolean): string[] {
  const n = tool.name;
  if (!kind) return [`novi alat ${n} nije razvrstan: dodaj ga u CLASSIFIED tek posle provere da ne dira novac`];
  const out: string[] = [];
  const hasBody = tool.body.length > 0 || Object.keys(tool.fixedBody ?? {}).length > 0 || !!tool.rawBodyField;
  if (kind === 'read') {
    if (isWrite(tool) || hasBody) out.push(`alat ${n} je razvrstan kao read, a nije čisto čitanje (${tool.method}, cls ${tool.cls}, telo ${hasBody})`);
    if (exempt[n]) out.push(`alat ${n} je read, ne sme biti u MONEY_EXEMPT`);
    return out;
  }
  if (!isWrite(tool)) out.push(`alat ${n} je razvrstan kao ${kind}, a samo čita: razvrstaj ga kao read`);
  if (kind === 'owner_exempt') {
    if (!isAdmin || !OWNER_EXEMPT_ALLOWED.includes(n)) out.push(`alat ${n} ne sme biti owner_exempt: samo Admin plan, cena i popust pretplate (${OWNER_EXEMPT_ALLOWED.join(', ')})`);
    if (exempt[n]) out.push(`alat ${n} je owner_exempt, ne treba mu unos u MONEY_EXEMPT`);
    return out;
  }
  if (isWrite(tool)) {
    const hits = moneyHits(tool);
    if (hits.length > 0 && !exempt[n]) out.push(`alat ${n} dira novac (${hits.join(', ')}): ne dodaj ga u MONEY_EXEMPT bez vlasnikove potvrde`);
  }
  return out;
}

const TABLES: [string, ToolDef[], boolean][] = [
  ['admin', TOOLS, true],
  ['pos', POS_TOOLS, false],
  ['hotel', HOTEL_TOOLS, false],
];
const ALL = TABLES.flatMap(([table, tools, isAdmin]) => tools.map((t) => ({ table, tool: t, isAdmin })));

const synth = (name: string, spec: Partial<Parameters<typeof build>[1]> & { path: string }): ToolDef =>
  build(name, { title: name, description: 'synthetic tool for a negative control', cls: 'sensitive', method: 'POST', pos: {}, ...spec });

describe('MCP does not touch money', () => {
  it('the three tables are not empty and tool names are unique across them', () => {
    for (const [table, tools] of TABLES) expect({ table, filled: tools.length > 20 }).toEqual({ table, filled: true });
    const names = ALL.map((x) => x.tool.name);
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
  });

  it('every tool is classified and none that changes data reads as money without a MONEY_EXEMPT entry', () => {
    const problems = ALL.flatMap(({ tool, isAdmin }) => checkTool(tool, CLASSIFIED[tool.name], MONEY_EXEMPT, isAdmin));
    expect(problems).toEqual([]);
  });

  it('has no stale entry in CLASSIFIED or MONEY_EXEMPT', () => {
    const byName = new Map(ALL.map((x) => [x.tool.name, x.tool]));
    const stale: string[] = [];
    for (const n of Object.keys(CLASSIFIED)) if (!byName.has(n)) stale.push(`zastareo unos u CLASSIFIED: ${n}`);
    for (const n of Object.keys(MONEY_EXEMPT)) {
      const t = byName.get(n);
      if (!t) stale.push(`zastareo unos u MONEY_EXEMPT: ${n} (alata nema)`);
      else if (CLASSIFIED[n] !== 'no_money' || !isWrite(t) || moneyHits(t).length === 0) stale.push(`zastareo unos u MONEY_EXEMPT: ${n} (ne dira novac, izbaci ga)`);
    }
    expect(stale).toEqual([]);
  });

  it('owner_exempt is only in the Admin table and only the listed plan, price and discount tools', () => {
    const adminNames = new Set(TOOLS.map((t) => t.name));
    const owner = Object.keys(CLASSIFIED).filter((n) => CLASSIFIED[n] === 'owner_exempt');
    expect(owner.sort()).toEqual([...OWNER_EXEMPT_ALLOWED].sort());
    for (const n of owner) expect({ n, admin: adminNames.has(n) }).toEqual({ n, admin: true });
  });

  it('the Admin table cannot issue, void or pay anything: invoices, credit notes, payments and bank lines are read only', () => {
    const billing = TOOLS.filter((t) => /^\/(invoices|credit-notes|payments|bank-imports)(\/|$)/.test(t.path));
    expect(billing.length).toBeGreaterThan(0); // an empty list could not fail
    expect(billing.filter(isWrite).map((t) => t.name)).toEqual([]);
  });

  it('every MONEY_EXEMPT entry has a one-sentence reason', () => {
    for (const [n, reason] of Object.entries(MONEY_EXEMPT)) expect({ n, ok: reason.trim().length > 20 }).toEqual({ n, ok: true });
  });

  describe('negative controls: the checker itself catches', () => {
    const charge = synth('charge_pos_payment', { path: '/orders/:id/pay', fields: { amount: z.number() }, required: ['amount'] });

    it('a payment tool that someone classified as no_money', () => {
      expect(moneyHits(charge).length).toBeGreaterThan(0);
      const problems = checkTool(charge, 'no_money', {}, false);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('charge_pos_payment dira novac');
    });

    it('the same tool passes only once it is named in MONEY_EXEMPT', () => {
      expect(checkTool(charge, 'no_money', { charge_pos_payment: 'test' }, false)).toEqual([]);
    });

    it('a tool that is not classified', () => {
      const t = synth('unclassified_tool', { path: '/things', fields: { note: z.string() } });
      expect(checkTool(t, CLASSIFIED[t.name], MONEY_EXEMPT, false)).toEqual([
        'novi alat unclassified_tool nije razvrstan: dodaj ga u CLASSIFIED tek posle provere da ne dira novac',
      ]);
    });

    it('money hidden in a nested input name, a query name, a fixed body and a raw body field', () => {
      const nested = synth('new_batch', { path: '/batches', fields: { lines: z.array(z.object({ unitCostMinor: z.number() }).strict()) } });
      const query = synth('new_query', { path: '/things/:id/mark', fields: { tipAmount: z.string() }, query: ['tipAmount'] });
      const fixed = synth('new_fixed', { path: '/things', fixed: { discountPercent: 10 } });
      const raw = synth('new_raw', { path: '/things', fields: { payload: z.record(z.string(), z.unknown()) }, raw: 'payload' });
      expect(moneyHits(nested)).toContain('input:cost');
      expect(moneyHits(query)).toContain('query:tip');
      expect(moneyHits(fixed)).toContain('fixedBody:discount');
      expect(moneyHits(raw)).toEqual([]); // the raw field is free-form: only its own name is seen
      expect(moneyHits(synth('refund_it', { path: '/things' }))).toContain('name:refund');
    });

    it('does not flag harmless names (description, taxProfileId, a plain note)', () => {
      const t = synth('create_thing', { path: '/things', fields: { description: z.string(), taxProfileId: z.string(), note: z.string() } });
      expect(moneyHits(t)).toEqual([]);
    });

    it('a read tool with a body or a method other than GET', () => {
      const post = synth('peek_things', { path: '/things', cls: 'read', method: 'POST', fields: { q: z.string() } });
      expect(checkTool(post, 'read', {}, false)[0]).toContain('nije čisto čitanje');
      const get = synth('list_things', { path: '/things', cls: 'read', method: 'GET', fields: { q: z.string() } });
      expect(checkTool(get, 'read', {}, false)).toEqual([]);
      expect(checkTool(get, 'no_money', {}, false)[0]).toContain('samo čita');
    });

    it('owner_exempt on a POS or hotel tool, or on an Admin tool outside the list', () => {
      const pos = POS_TOOLS.find((t) => t.name === 'update_pos_product')!;
      const hotel = HOTEL_TOOLS.find((t) => t.name === 'set_hotel_rate_days')!;
      const pay = TOOLS.find((t) => t.name === 'update_subscription')!;
      expect(checkTool(pos, 'owner_exempt', {}, false)[0]).toContain('ne sme biti owner_exempt');
      expect(checkTool(hotel, 'owner_exempt', {}, false)[0]).toContain('ne sme biti owner_exempt');
      expect(checkTool(pay, 'owner_exempt', {}, true)[0]).toContain('ne sme biti owner_exempt');
      expect(checkTool(synth('update_plan', { path: '/plans' }), 'owner_exempt', {}, false)[0]).toContain('ne sme biti owner_exempt');
    });
  });
});
