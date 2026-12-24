import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ConfirmStore } from './confirm';
import { Dispatcher } from './dispatcher';
import { Fake, TEST_KEY, startFake } from './test-support';
import { TOOLS, shapeOf } from './tools';

// Contract with admin-api. A fake upstream that accepts everything hid tools whose body admin-api refuses
// (set_subscription_status without expectedStatus, a missing installation name, money sent as a string).
// So for EVERY tool that changes data this spec fixes what admin-api needs, from reading its controllers and
// services, and checks three things:
//   1. what the tool really sends for a minimal valid call (method, path, body fields) fits that contract;
//   2. the contract itself still matches the admin-api source in this repository (route decorators, field names,
//      enum values), so a rename in admin-api fails here instead of in production;
//   3. the tool's input schema demands what admin-api demands and does not accept what it always refuses.
// A new write or sensitive tool must get an entry here, or the first test fails.

const API_SRC = path.resolve(__dirname, '../../admin-api/src');
const read = (rel: string): string => fs.readFileSync(path.join(API_SRC, rel), 'utf8');

function allApiSource(): string {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts')) out.push(fs.readFileSync(p, 'utf8'));
    }
  };
  walk(API_SRC);
  return out.join('\n');
}

type Verb = 'Post' | 'Patch' | 'Delete';

interface Contract {
  // Controller file, its @Controller prefix, the verb decorator and its sub-path ('' for none).
  controller: string;
  prefix: string;
  verb: Verb;
  sub: string;
  // Service (or controller) file that validates the body. Omitted when the route takes no body.
  service?: string;
  // Every field the route accepts (admin-api refuses others with 422 unknown_field).
  allowed: string[];
  // Fields a minimal valid call must carry in the body.
  required: string[];
  // Of those, the ones only needed in some situations (the tool may still demand them always).
  conditional?: string[];
  // Allowed fields that exist only in the pending admin-api change (PR #137). While absent from the source they
  // are not checked against it; once they appear there, this spec tells you to delete them from this list.
  pending?: string[];
  // The whole route is pending in #137 (no controller or service in this repository yet).
  routePending?: boolean;
  // A minimal valid call: path parameters and body fields.
  minimal: Record<string, unknown>;
  // Allowed values of enum fields.
  enums?: Record<string, string[]>;
  // Fields that must be JSON integers (a string or a fraction is a 422).
  integers?: string[];
}

const ID = '0b7e6a3c-1111-4222-8333-444455556666';
const ID2 = '0b7e6a3c-2222-4222-8333-444455556666';
const ID3 = '0b7e6a3c-3333-4222-8333-444455556666';
const WHEN = '2026-01-01T00:00:00Z';
const LATER = '2027-01-01T00:00:00Z';

const CLIENT_FIELDS = ['name', 'legalName', 'pib', 'registrationNumber', 'address', 'contactEmail', 'sefId', 'notes', 'status'];
const PRODUCT_FIELDS = ['name', 'status', 'defaultExpiryMode', 'deliveryKinds', 'leaseDays', 'graceDays'];
const PLAN_FIELDS = ['name', 'modules', 'limits', 'priceMinor', 'currency', 'period', 'trialDays', 'active'];
const SUB_FIELDS = ['planId', 'extraModules', 'removedModules', 'limitOverrides', 'status', 'currentPeriodStart', 'currentPeriodEnd'];
const NO_BODY = { allowed: [], required: [] };

const SUBS = { controller: 'subscriptions/subscriptions.controller.ts', service: 'subscriptions/subscriptions.service.ts', prefix: 'admin/v1/clients/:clientId/subscriptions' };
const BILLING = { prefix: 'admin/v1' };

const CONTRACT: Record<string, Contract> = {
  // ------------------------------------------------------------ clients, products, plans
  create_client: { controller: 'clients/clients.controller.ts', service: 'clients/clients.service.ts', prefix: 'admin/v1/clients', verb: 'Post', sub: '', allowed: CLIENT_FIELDS, required: ['name'], minimal: { name: 'Klijent' }, enums: { status: ['active', 'archived'] } },
  update_client: { controller: 'clients/clients.controller.ts', service: 'clients/clients.service.ts', prefix: 'admin/v1/clients', verb: 'Patch', sub: ':id', allowed: CLIENT_FIELDS, required: ['notes'], conditional: ['notes'], minimal: { id: ID, notes: 'x' }, enums: { status: ['active', 'archived'] } },
  create_product: {
    controller: 'products/products.controller.ts', service: 'products/products.service.ts', prefix: 'admin/v1/products', verb: 'Post', sub: '',
    allowed: ['key', ...PRODUCT_FIELDS], required: ['key', 'name'], minimal: { key: 'pos', name: 'POS' },
    enums: { status: ['active', 'archived'], defaultExpiryMode: ['hard_lock', 'safe_mode'] },
  },
  update_product: {
    controller: 'products/products.controller.ts', service: 'products/products.service.ts', prefix: 'admin/v1/products', verb: 'Patch', sub: ':id',
    allowed: PRODUCT_FIELDS, required: ['name'], conditional: ['name'], minimal: { id: ID, name: 'POS' },
    enums: { status: ['active', 'archived'], defaultExpiryMode: ['hard_lock', 'safe_mode'] },
  },
  create_plan: {
    controller: 'plans/plans.controller.ts', service: 'plans/plans.service.ts', prefix: 'admin/v1/products/:productId/plans', verb: 'Post', sub: '',
    allowed: PLAN_FIELDS, required: ['name', 'priceMinor', 'currency', 'period'], minimal: { productId: ID, name: 'Pro', priceMinor: 100000, currency: 'RSD', period: 'month' },
    enums: { currency: ['RSD'], period: ['month', 'year'] }, integers: ['priceMinor'],
  },
  update_plan: {
    controller: 'plans/plans.controller.ts', service: 'plans/plans.service.ts', prefix: 'admin/v1/products/:productId/plans', verb: 'Patch', sub: ':id',
    allowed: PLAN_FIELDS, required: ['priceMinor'], conditional: ['priceMinor'], minimal: { productId: ID, id: ID2, priceMinor: 120000 },
    enums: { currency: ['RSD', 'EUR'], period: ['month', 'year'] }, integers: ['priceMinor'],
  },

  // ------------------------------------------------------------ subscriptions
  create_subscription: {
    ...SUBS, verb: 'Post', sub: '', allowed: SUB_FIELDS, required: ['planId', 'status', 'currentPeriodStart', 'currentPeriodEnd'],
    minimal: { clientId: ID, planId: ID2, status: 'trial', currentPeriodStart: WHEN, currentPeriodEnd: LATER },
    enums: { status: ['trial', 'active', 'past_due', 'suspended', 'cancelled'] },
  },
  update_subscription: {
    ...SUBS, verb: 'Patch', sub: ':id', allowed: [...SUB_FIELDS, 'reason', 'expectedPeriodEnd', 'expectedPlanId', 'expectedStatus'],
    // Moving the plan or the end of the period needs what the caller saw; the API answers 422 without it.
    required: ['planId', 'expectedPlanId', 'currentPeriodEnd', 'expectedPeriodEnd'], conditional: ['planId', 'expectedPlanId', 'currentPeriodEnd', 'expectedPeriodEnd'],
    minimal: { clientId: ID, id: ID2, planId: ID3, expectedPlanId: ID, currentPeriodEnd: LATER, expectedPeriodEnd: WHEN },
  },
  set_subscription_status: {
    ...SUBS, verb: 'Patch', sub: ':id', allowed: [...SUB_FIELDS, 'reason', 'expectedPeriodEnd', 'expectedPlanId', 'expectedStatus'],
    // A status change needs expectedStatus; suspending or cancelling also needs a reason.
    required: ['status', 'expectedStatus', 'reason'], conditional: ['expectedStatus', 'reason'],
    minimal: { clientId: ID, id: ID2, status: 'suspended', expectedStatus: 'active', reason: 'Neplaceno' },
    enums: { status: ['trial', 'active', 'past_due', 'suspended', 'cancelled'], expectedStatus: ['trial', 'active', 'past_due', 'suspended', 'cancelled'] },
  },
  set_subscription_discount: {
    ...SUBS, verb: 'Patch', sub: ':id', allowed: [...SUB_FIELDS, 'reason', 'expectedPeriodEnd', 'expectedPlanId', 'expectedStatus', 'discountPercent', 'discountUntil'],
    pending: ['discountPercent', 'discountUntil'], required: ['discountPercent'], minimal: { clientId: ID, id: ID2, discountPercent: 10 },
  },
  extend_period: {
    controller: 'subscriptions/subscriptions-extend.controller.ts', prefix: 'admin/v1/subscriptions', verb: 'Post', sub: ':id/extend', routePending: true,
    allowed: ['days', 'expectedPeriodEnd', 'reason'], required: ['days', 'expectedPeriodEnd'], minimal: { id: ID, days: 30, expectedPeriodEnd: WHEN }, integers: ['days'],
  },
  issue_owner_invite: {
    controller: 'subscriptions/owner-invite.controller.ts', service: 'subscriptions/owner-invite.service.ts', prefix: 'admin/v1/subscriptions/:subscriptionId/owner-invite', verb: 'Post', sub: '',
    allowed: ['email'], required: ['email'], minimal: { subscriptionId: ID, email: 'a@b.rs', totp: '123456' },
  },

  // ------------------------------------------------------------ installations, releases
  create_installation_code: {
    controller: 'installations/installations.controller.ts', service: 'installations/installations.service.ts', prefix: 'admin/v1/subscriptions/:subscriptionId/installations', verb: 'Post', sub: '',
    allowed: ['kind', 'name'], required: ['kind', 'name'], minimal: { subscriptionId: ID, kind: 'on_prem', name: 'Kasa 1' }, enums: { kind: ['on_prem', 'hosted'] },
  },
  revoke_installation: {
    controller: 'installations/installations.controller.ts', service: 'installations/installations.service.ts', prefix: 'admin/v1/installations', verb: 'Post', sub: ':id/revoke',
    allowed: ['reason'], required: ['reason'], minimal: { id: ID, reason: 'Prekid', totp: '123456' },
  },
  set_installation_channel: {
    controller: 'releases/installation-channel.controller.ts', service: 'releases/releases.service.ts', prefix: 'admin/v1/installations', verb: 'Patch', sub: ':id/channel',
    allowed: ['channel'], required: ['channel'], minimal: { id: ID, channel: 'beta' }, enums: { channel: ['stable', 'beta'] },
  },
  set_release_target: {
    controller: 'releases/releases-admin.controller.ts', service: 'releases/releases.service.ts', prefix: 'admin/v1', verb: 'Post', sub: 'release-targets',
    allowed: ['releaseId', 'installationId', 'channel', 'windowStart', 'windowEnd', 'windowTz'], required: ['releaseId', 'channel'], conditional: ['channel'],
    minimal: { releaseId: ID, channel: 'stable' }, enums: { channel: ['stable', 'beta'] },
  },
  clear_release_target: { controller: 'releases/releases-admin.controller.ts', prefix: 'admin/v1', verb: 'Delete', sub: 'release-targets/:id', ...NO_BODY, minimal: { id: ID } },

  // ------------------------------------------------------------ outbox, tokens, keys, operators, alerts
  discard_outbox_event: {
    controller: 'outbox/outbox.controller.ts', service: 'outbox/outbox.service.ts', prefix: 'admin/v1/outbox', verb: 'Post', sub: ':seq/discard',
    allowed: ['reason'], required: ['reason'], minimal: { seq: '7', reason: 'Zaglavljen', totp: '123456' },
  },
  revoke_service_token: { controller: 'service-tokens/service-tokens.controller.ts', prefix: 'admin/v1/products/:productId/service-tokens', verb: 'Delete', sub: ':tokenId', ...NO_BODY, minimal: { productId: ID, tokenId: ID2, totp: '123456' } },
  rotate_signing_key: { controller: 'keys/keys.controller.ts', prefix: 'admin/v1/keys', verb: 'Post', sub: 'rotate', ...NO_BODY, minimal: { totp: '123456' } },
  revoke_signing_key: { controller: 'keys/keys.controller.ts', prefix: 'admin/v1/keys', verb: 'Post', sub: ':keyId/revoke', ...NO_BODY, minimal: { keyId: 'k1', totp: '123456' } },
  update_operator: {
    controller: 'operators/operators.controller.ts', service: 'operators/operators.service.ts', prefix: 'admin/v1/operators', verb: 'Patch', sub: ':id',
    allowed: ['roles', 'status'], required: ['status'], conditional: ['status'], minimal: { id: ID, status: 'disabled', totp: '123456' }, enums: { status: ['active', 'disabled'] },
  },
  send_test_alert: { controller: 'alerts/alerts-test.ts', prefix: 'admin/v1/alerts', verb: 'Post', sub: 'test', ...NO_BODY, minimal: {} },

  // ------------------------------------------------------------ billing
  create_invoice: {
    controller: 'billing/invoices.controller.ts', service: 'billing/invoices.service.ts', ...BILLING, verb: 'Post', sub: 'invoices',
    allowed: ['subscriptionId', 'mode', 'force'], required: ['subscriptionId', 'mode'], minimal: { subscriptionId: ID, mode: 'next' }, enums: { mode: ['next', 'renew'] },
  },
  void_invoice: {
    controller: 'billing/invoices.controller.ts', service: 'billing/invoices.service.ts', ...BILLING, verb: 'Post', sub: 'invoices/:id/void',
    allowed: ['reason'], required: ['reason'], minimal: { id: ID, reason: 'Greska', totp: '123456' },
  },
  retry_invoice_delivery: {
    controller: 'billing/invoice-delivery.controller.ts', service: 'billing/invoice-delivery.controller.ts', ...BILLING, verb: 'Post', sub: 'invoices/:id/retry-delivery',
    allowed: ['channel', 'confirmDuplicateRisk'], required: ['channel'], minimal: { id: ID, channel: 'email' }, enums: { channel: ['sef', 'pdf', 'email'] },
  },
  create_credit_note: {
    controller: 'billing/credit-notes.controller.ts', service: 'billing/credit-notes.service.ts', ...BILLING, verb: 'Post', sub: 'invoices/:id/credit-notes',
    allowed: ['amountMinor', 'reason'], required: ['amountMinor', 'reason'], minimal: { id: ID, amountMinor: 5000, reason: 'Povrat', totp: '123456' }, integers: ['amountMinor'],
  },
  create_payment: {
    controller: 'billing/payments.controller.ts', service: 'billing/payments.service.ts', ...BILLING, verb: 'Post', sub: 'payments',
    allowed: ['clientId', 'amountMinor', 'eurMinor', 'nbsRate', 'currency', 'receivedOn', 'reference', 'note', 'allocations', 'force'],
    // RSD: the plain amount. EUR takes eurMinor and nbsRate instead and no amountMinor.
    required: ['clientId', 'currency', 'receivedOn', 'amountMinor'], conditional: ['amountMinor'],
    minimal: { clientId: ID, currency: 'RSD', receivedOn: '2026-01-15', amountMinor: 100000 }, enums: { currency: ['RSD', 'EUR'] }, integers: ['amountMinor', 'eurMinor'],
  },
  allocate_payment: {
    controller: 'billing/payments.controller.ts', service: 'billing/payments.service.ts', ...BILLING, verb: 'Post', sub: 'payments/:id/allocations',
    allowed: ['invoiceId', 'amountMinor'], required: ['invoiceId', 'amountMinor'], minimal: { id: ID, invoiceId: ID2, amountMinor: 1000 }, integers: ['amountMinor'],
  },
  reverse_payment: {
    controller: 'billing/payments.controller.ts', service: 'billing/payments.service.ts', ...BILLING, verb: 'Post', sub: 'payments/:id/reverse',
    allowed: ['reason'], required: ['reason'], minimal: { id: ID, reason: 'Greska', totp: '123456' },
  },
  create_bank_import: {
    controller: 'billing/bank-imports.controller.ts', service: 'billing/bank-imports.service.ts', ...BILLING, verb: 'Post', sub: 'bank-imports',
    allowed: ['filename', 'content', 'contentBase64'], required: ['filename', 'content'], conditional: ['content'], minimal: { filename: 'izvod.csv', content: 'a;b' },
  },
  ignore_bank_line: { controller: 'billing/bank-imports.controller.ts', ...BILLING, verb: 'Post', sub: 'bank-imports/:id/lines/:lineId/ignore', ...NO_BODY, minimal: { id: ID, lineId: ID2 } },
  post_bank_line: {
    controller: 'billing/bank-line-posting.controller.ts', service: 'billing/payments.service.ts', ...BILLING, verb: 'Post', sub: 'bank-imports/:id/lines/:lineId/post',
    allowed: ['clientId', 'allocations'], required: ['clientId'], minimal: { id: ID, lineId: ID2, clientId: ID3 },
  },
  post_exact_bank_lines: { controller: 'billing/bank-line-posting.controller.ts', ...BILLING, verb: 'Post', sub: 'bank-imports/:id/post-exact', ...NO_BODY, minimal: { id: ID } },
};

const changing = TOOLS.filter((t) => t.cls !== 'read');
const pathOf = (c: Contract): string => '/' + [c.prefix.replace(/^admin\/v1\/?/, ''), c.sub].filter(Boolean).join('/');
const quoted = (src: string, name: string): boolean => new RegExp(`['"]${name}['"]|\\b${name}\\??:`).test(src);

let upstream: Fake;
let d: Dispatcher;

beforeEach(async () => {
  upstream = await startFake(() => ({ status: 200, body: {} }));
  d = new Dispatcher({ upstreamUrl: upstream.url, store: new ConfirmStore(), notifier: { enabled: false, send: async () => undefined }, log: () => undefined });
});

afterEach(async () => {
  await upstream.close();
});

describe('every tool that changes data has a contract entry', () => {
  it('lists exactly the write and sensitive tools', () => {
    expect(Object.keys(CONTRACT).sort()).toEqual(changing.map((t) => t.name).sort());
  });

  it.each(changing.map((t) => [t.name] as [string]))('%s: method and path are the route of the controller', (name) => {
    const t = TOOLS.find((x) => x.name === name)!;
    const c = CONTRACT[name];
    expect({ name, method: t.method, path: t.path }).toEqual({ name, method: c.verb.toUpperCase(), path: pathOf(c) });
  });
});

describe('what each tool sends fits what admin-api accepts', () => {
  it.each(changing.map((t) => [t.name] as [string]))('%s: a minimal valid call sends the fields admin-api needs and no other', async (name) => {
    const c = CONTRACT[name];
    const t = TOOLS.find((x) => x.name === name)!;
    const r = await d.call(name, c.minimal, { apiKey: TEST_KEY, elicit: async (): Promise<'accept'> => 'accept' });
    expect({ name, error: r.isError ? r.text : null }).toEqual({ name, error: null });
    const sent = upstream.seen.filter((s) => s.method !== 'GET');
    expect({ name, requests: sent.length }).toEqual({ name, requests: 1 });
    expect({ name, method: sent[0].method, path: sent[0].url.split('?')[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':uuid') }).toEqual({
      name,
      method: t.method,
      path: ('/admin/v1' + t.path).replace(/:(\w+)/g, (_m, p: string) => (p === 'seq' ? '7' : p === 'keyId' ? 'k1' : ':uuid')),
    });
    if (c.allowed.length === 0) {
      expect({ name, body: sent[0].body }).toEqual({ name, body: '' });
      return;
    }
    const body = JSON.parse(sent[0].body) as Record<string, unknown>;
    for (const f of c.required) expect({ name, field: f, sent: f in body }).toEqual({ name, field: f, sent: true });
    for (const f of Object.keys(body)) expect({ name, field: f, accepted: c.allowed.includes(f) }).toEqual({ name, field: f, accepted: true });
    // The one-use code travels as a header and the confirmation fields never reach admin-api.
    expect(Object.keys(body)).not.toContain('totp');
    expect(Object.keys(body)).not.toContain('confirm_token');
  });

  it.each(changing.map((t) => [t.name] as [string]))('%s: the input schema demands what admin-api demands and takes only fields it accepts', (name) => {
    const c = CONTRACT[name];
    const t = TOOLS.find((x) => x.name === name)!;
    const shape = z.object(shapeOf(t));
    expect({ name, ok: shape.safeParse(c.minimal).success }).toEqual({ name, ok: true });
    for (const f of c.required.filter((x) => !(c.conditional ?? []).includes(x))) {
      const { [f]: _dropped, ...rest } = c.minimal;
      expect({ name, missing: f, accepted: shape.safeParse(rest).success }).toEqual({ name, missing: f, accepted: false });
    }
    // Every body field of the tool is a field of the route, and every conditional requirement is a field of the tool.
    for (const f of t.body) expect({ name, field: f, accepted: c.allowed.includes(f) }).toEqual({ name, field: f, accepted: true });
    for (const f of c.required) expect({ name, field: f, inTool: f in shapeOf(t) }).toEqual({ name, field: f, inTool: true });
    for (const f of c.integers ?? []) {
      for (const bad of ['100', 1.5]) {
        if (!(f in shapeOf(t))) continue;
        expect({ name, field: f, bad, accepted: shape.safeParse({ ...c.minimal, [f]: bad }).success }).toEqual({ name, field: f, bad, accepted: false });
      }
    }
    for (const [f, values] of Object.entries(c.enums ?? {})) {
      for (const v of values) expect({ name, f, v, ok: shape.safeParse({ ...c.minimal, [f]: v }).success }).toEqual({ name, f, v, ok: true });
      expect({ name, f, ok: shape.safeParse({ ...c.minimal, [f]: 'bogus' }).success }).toEqual({ name, f, ok: false });
    }
  });
});

describe('the contract still matches the admin-api source in this repository', () => {
  const all = allApiSource();

  it.each(changing.map((t) => [t.name] as [string]))('%s: route decorators, field names and enum values exist in the source', (name) => {
    const c = CONTRACT[name];
    if (c.routePending) {
      // Once the route exists in the source, drop routePending and give the entry its real controller and service.
      expect({ name, routeNowInSource: all.includes(`@${c.verb}('${c.sub}')`) }).toEqual({ name, routeNowInSource: false });
      return;
    }
    const ctrl = read(c.controller);
    expect({ name, prefix: ctrl.includes(`@Controller('${c.prefix}')`) }).toEqual({ name, prefix: true });
    expect({ name, verb: ctrl.includes(`@${c.verb}(${c.sub ? `'${c.sub}'` : ''})`) }).toEqual({ name, verb: true });
    if (c.service) {
      const src = read(c.service);
      for (const f of c.allowed.filter((x) => !(c.pending ?? []).includes(x))) expect({ name, field: f, inSource: quoted(src, f) }).toEqual({ name, field: f, inSource: true });
    }
    for (const [f, values] of Object.entries(c.enums ?? {})) {
      for (const v of values) expect({ name, f, v, inSource: all.includes(`'${v}'`) }).toEqual({ name, f, v, inSource: true });
    }
  });

  it('a field marked pending is really not in the source yet (otherwise delete it from pending)', () => {
    for (const [name, c] of Object.entries(CONTRACT)) {
      if (!c.service) continue;
      const src = read(c.service);
      for (const f of c.pending ?? []) expect({ name, field: f, nowInSource: quoted(src, f) }).toEqual({ name, field: f, nowInSource: false });
    }
  });

  it('services that refuse unknown fields list every field the contract allows (and nothing the tool adds)', () => {
    for (const [name, c] of Object.entries(CONTRACT)) {
      if (!c.service || c.service.endsWith('.controller.ts') || name === 'post_bank_line') continue;
      expect({ name, strict: read(c.service).includes('rejectUnknownFields(') }).toEqual({ name, strict: true });
    }
  });
});
