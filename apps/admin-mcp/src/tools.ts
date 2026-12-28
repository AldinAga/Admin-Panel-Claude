import { z, ZodTypeAny } from 'zod';

// One declarative table drives every tool: name, title, route, method, parameter schema and class.
// The server is a thin proxy: it holds no business rule. The API (admin-api) validates every value and
// decides who may do what; the Zod shapes here only bound the size and type of what is forwarded.
//
// Left out on purpose: creating operators (a password would pass through the model) and minting service tokens
// (a long-lived secret would land in the transcript); both are done in the admin UI. Listing and revoking tokens stay.
// Left out on purpose: sign-in (/admin/v1/auth/*) and API keys (/admin/v1/api-keys): a key never makes or
// revokes keys. The machine-facing /v1/* routes (activation, heartbeat, manifests, releases publishing) are
// not operator routes and are not here either.

export type ToolClass = 'read' | 'write' | 'sensitive';
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

// A tool of a restaurant's POS (pos-tools.ts) instead of admin-api: it takes a `restaurant` name and the
// route is under the POS prefix. denyValues: path parameter values the tool refuses before anything is sent.
// local: answered by this server from its own list, nothing is sent to any POS and no restaurant is chosen.
export interface PosMeta {
  denyValues?: Record<string, string[]>;
  local?: boolean;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  cls: ToolClass;
  method: HttpMethod;
  // Route template under /admin/v1, `:name` marks a path parameter.
  path: string;
  pathParams: string[];
  // Input names sent as query string, and as JSON body (the rest of `fields`).
  query: string[];
  body: string[];
  fixedBody?: Record<string, unknown>;
  // The whole body is this one object field (routes whose body is a structured object).
  rawBodyField?: string;
  // Input shape without path parameters, limit/cursor, totp and confirm_token (those are added by `shapeOf`).
  fields: Record<string, ZodTypeAny>;
  list: boolean;
  // The API route demands a fresh X-TOTP code.
  totp: boolean;
  // GET route (same path parameters) read for the "before" half of a confirmation preview.
  before?: string;
  // Input names never shown in a preview.
  redact: string[];
  // Keys removed, at any depth, from the answer before it is returned (who did it and from where, not what happened).
  strip?: string[];
  // Fields of the GET answer shown as "before" in a preview, instead of the fields the call changes.
  beforeKeys?: string[];
  // Query string of the "before" GET, built from the call's parameters.
  beforeQuery?: (params: Record<string, unknown>) => string;
  // Turns the (scrubbed) GET answer into what the preview shows as "before"; a throw shows "unavailable".
  beforeView?: (current: unknown, params: Record<string, unknown>) => unknown;
  // A sentence for the human in the preview, for effects the route does not show (for example an e-mail the
  // hotel sends). `current` is the scrubbed "before" answer, undefined when it could not be read.
  notice?: (params: Record<string, unknown>, current: unknown) => string | undefined;
  // Extra read-only GETs for the preview, shown under "details" (for example a room name instead of an id). `read`
  // fetches an allowed GET path with the same key as "before" and returns the scrubbed answer; a throw shows "unavailable".
  lookups?: Record<string, (params: Record<string, unknown>, read: (path: string) => Promise<unknown>) => Promise<unknown>>;
  pos?: PosMeta;
  // A tool of a hotel (hotel-tools.ts): takes a `hotel` name, the route is the hotel API's own (no prefix).
  hotel?: PosMeta;
  // A read whose route has no limit: when the answer is a JSON array longer than this, only the first maxItems are returned.
  maxItems?: number;
}

export const MAX_LIST_LIMIT = 50;
export const DEFAULT_LIST_LIMIT = 25;

// Path parameters become part of the upstream path, so they are restricted to harmless identifiers
// (UUIDs, numeric sequence numbers, key ids). No dots-only values, no slashes, no encoded slashes.
export const PATH_PARAM_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

const PARAM_HELP: Record<string, string> = {
  id: 'Identifier, as returned by the list or get tools.',
  clientId: 'Client identifier.',
  productId: 'Product identifier.',
  subscriptionId: 'Subscription identifier.',
  installationId: 'Installation identifier.',
  tokenId: 'Service token identifier.',
  keyId: 'Signing key identifier.',
  seq: 'Outbox sequence number.',
  lineId: 'Bank statement line identifier.',
  groupId: 'Modifier group identifier.',
  moduleKey: 'Module key, as returned by list_pos_modules.',
};

export const s = (d: string, max = 500) => z.string().min(1).max(max).describe(d);
const iso = (d: string) => z.string().max(40).describe(`${d} (ISO 8601 timestamp)`);
export const int = (d: string, min: number, max: number) => z.number().int().min(min).max(max).describe(d);
export const bool = (d: string) => z.boolean().describe(d);
const strList = (d: string) => z.array(z.string().max(100)).max(100).describe(d);
const obj = (d: string) => z.record(z.string(), z.unknown()).describe(d);
// admin-api accepts money only as a JSON integer (a string or a fraction is a 422), so the tool takes nothing else.
const money = (d: string) => z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).describe(d);
const ENTITY_STATUS = z.enum(['active', 'archived']);

export interface Spec {
  title: string;
  description: string;
  cls: ToolClass;
  method: HttpMethod;
  path: string;
  fields?: Record<string, ZodTypeAny>;
  required?: string[];
  query?: string[];
  fixed?: Record<string, unknown>;
  raw?: string;
  list?: boolean;
  totp?: boolean;
  before?: string;
  redact?: string[];
  strip?: string[];
  beforeKeys?: string[];
  beforeQuery?: ToolDef['beforeQuery'];
  beforeView?: ToolDef['beforeView'];
  notice?: ToolDef['notice'];
  lookups?: ToolDef['lookups'];
  pos?: PosMeta;
  hotel?: PosMeta;
  maxItems?: number;
}

const SUB_STATUS = z.enum(['trial', 'active', 'past_due', 'suspended', 'cancelled']);

const SUB_GRANT = {
  planId: s('Plan identifier.'),
  extraModules: strList('Modules granted on top of the plan.'),
  removedModules: strList('Modules taken away from the plan.'),
  limitOverrides: obj('Per-limit overrides, limit name to value.'),
  currentPeriodStart: iso('Start of the current period'),
  currentPeriodEnd: iso('End of the current period'),
};

const CLIENT_FIELDS = {
  name: s('Display name.', 200),
  legalName: s('Legal name.', 300),
  pib: s('Tax number (PIB), exactly 9 digits.', 9),
  registrationNumber: s('Company registration number.', 50),
  address: s('Address.', 500),
  contactEmail: s('Contact email.', 254),
  sefId: s('SEF identifier.', 100),
  notes: z.string().max(5000).describe('Internal notes.'),
};

const PRODUCT_FIELDS = {
  name: s('Display name.', 200),
  status: ENTITY_STATUS.describe('Product status.'),
  defaultExpiryMode: z.enum(['hard_lock', 'safe_mode']).describe('Default licence expiry mode.'),
  deliveryKinds: z.array(z.enum(['on_prem', 'hosted'])).min(1).max(2).describe('Delivery kinds.'),
  leaseDays: int('Licence lease length in days; lease plus grace is at most 90.', 1, 90),
  graceDays: int('Grace days after the lease, 0 to 60.', 0, 60),
};

const PLAN_FIELDS = {
  name: s('Plan name.', 200),
  modules: strList('Modules the plan includes.'),
  limits: obj('Limits, limit name to a whole number or null (unlimited).'),
  priceMinor: int('Price in minor units (para).', 0, Number.MAX_SAFE_INTEGER),
  period: z.enum(['month', 'year']).describe('Billing period.'),
  trialDays: int('Trial length in days.', 0, 365),
  active: bool('Whether the plan can be sold.'),
};

const PAGE_NOTE =' Returns one page; pass nextCursor back as cursor for the next page.';

const SPECS: Record<string, Spec> = {
  // ---------------------------------------------------------------- dashboard, audit, outbox, alerts
  get_dashboard: { title: 'Dashboard summary', description: 'Counts of clients, subscriptions, installations, outbox and signing keys.', cls: 'read', method: 'GET', path: '/dashboard' },
  get_dashboard_trends: {
    title: 'Dashboard trends',
    description: 'Daily totals for the last 7 or 30 days.',
    cls: 'read',
    method: 'GET',
    path: '/dashboard/trends',
    fields: { days: z.enum(['7', '30']).describe('Window in days.') },
    required: ['days'],
  },
  list_audit_events: {
    title: 'Audit log',
    description: 'Audit events, newest first. entityId needs entityType.' + PAGE_NOTE,
    cls: 'read',
    method: 'GET',
    path: '/audit',
    fields: { entityType: s('Entity type, for example subscription.', 64), entityId: s('Entity identifier.', 64) },
    list: true,
  },
  list_outbox: {
    title: 'Outbox events',
    description: 'Events waiting for the worker. stuck=true shows only events that keep failing.' + PAGE_NOTE,
    cls: 'read',
    method: 'GET',
    path: '/outbox',
    fields: { stuck: z.enum(['true', 'false']).describe('Only stuck events.') },
    list: true,
  },
  discard_outbox_event: {
    title: 'Discard an outbox event',
    description: 'Permanently discards a pending event: it is never delivered. Needs a reason.',
    cls: 'sensitive',
    method: 'POST',
    path: '/outbox/:seq/discard',
    fields: { reason: s('Why the event is discarded.', 500) },
    required: ['reason'],
    totp: true,
  },
  send_test_alert: {
    title: 'Send a test alert',
    description: 'Sends one test message through the alert channel (Telegram).',
    cls: 'write',
    method: 'POST',
    path: '/alerts/test',
  },

  // ---------------------------------------------------------------- clients
  list_clients: {
    title: 'List clients',
    description: 'Clients, optionally filtered by a search text.' + PAGE_NOTE,
    cls: 'read',
    method: 'GET',
    path: '/clients',
    fields: { q: s('Search text for the client name.', 100) },
    list: true,
  },
  get_client: { title: 'Get a client', description: 'One client with its details.', cls: 'read', method: 'GET', path: '/clients/:id' },
  create_client: {
    title: 'Create a client',
    description: 'Creates a client.',
    cls: 'sensitive',
    method: 'POST',
    path: '/clients',
    fields: { ...CLIENT_FIELDS, status: ENTITY_STATUS.describe('Client status, default active.') },
    required: ['name'],
  },
  update_client: {
    title: 'Update a client',
    description: 'Changes the given fields of a client, including status (active or archived).',
    cls: 'sensitive',
    method: 'PATCH',
    path: '/clients/:id',
    fields: { ...CLIENT_FIELDS, status: ENTITY_STATUS.describe('Client status, active or archived.') },
    before: '/clients/:id',
  },
  get_client_billing_summary: { title: 'Client billing summary', description: 'Open, overdue and credit amounts for one client.', cls: 'read', method: 'GET', path: '/clients/:id/billing-summary' },

  // ---------------------------------------------------------------- products, plans
  list_products: { title: 'List products', description: 'Products.' + PAGE_NOTE, cls: 'read', method: 'GET', path: '/products', list: true },
  get_product: { title: 'Get a product', description: 'One product.', cls: 'read', method: 'GET', path: '/products/:id' },
  get_product_catalogue: { title: 'Product catalogue', description: 'Modules and limits a product offers.', cls: 'read', method: 'GET', path: '/products/:id/catalogue' },
  create_product: {
    title: 'Create a product',
    description: 'Creates a product with a unique key.',
    cls: 'write',
    method: 'POST',
    path: '/products',
    fields: { key: s('Unique product key: lower case letter first, then lower case letters, digits and underscore (2 to 32 characters).', 32), ...PRODUCT_FIELDS },
    required: ['key', 'name'],
  },
  update_product: {
    title: 'Update a product',
    description: 'Changes the given fields of a product, including status and licence lease.',
    cls: 'sensitive',
    method: 'PATCH',
    path: '/products/:id',
    fields: PRODUCT_FIELDS,
    before: '/products/:id',
  },
  list_plans: { title: 'List plans', description: 'Plans of a product, with prices.' + PAGE_NOTE, cls: 'read', method: 'GET', path: '/products/:productId/plans', list: true },
  get_plan: { title: 'Get a plan', description: 'One plan with price, modules and limits.', cls: 'read', method: 'GET', path: '/products/:productId/plans/:id' },
  create_plan: {
    title: 'Create a plan',
    description: 'Creates a plan with a price (priceMinor is in minor units, para).',
    cls: 'sensitive',
    method: 'POST',
    path: '/products/:productId/plans',
    fields: { ...PLAN_FIELDS, currency: z.enum(['RSD']).describe('Currency code; plans are priced in RSD only.') },
    required: ['name', 'priceMinor', 'currency', 'period'],
  },
  update_plan: {
    title: 'Update a plan or its price',
    description: 'Changes the given fields of a plan, including price. Existing subscriptions are affected by the API rules.',
    cls: 'sensitive',
    method: 'PATCH',
    path: '/products/:productId/plans/:id',
    fields: { ...PLAN_FIELDS, currency: z.enum(['RSD', 'EUR']).describe('Currency code; an old EUR plan may keep EUR, nothing can be moved to EUR.') },
    before: '/products/:productId/plans/:id',
  },

  // ---------------------------------------------------------------- subscriptions
  list_subscriptions: {
    title: 'List subscriptions',
    description: 'Subscriptions across all clients, newest first.' + PAGE_NOTE,
    cls: 'read',
    method: 'GET',
    path: '/subscriptions',
    fields: { productId: s('Only this product.', 64), clientId: s('Only this client.', 64), status: SUB_STATUS.describe('Only this status.') },
    list: true,
  },
  get_subscription: { title: 'Get a subscription', description: 'One subscription with what it grants today.', cls: 'read', method: 'GET', path: '/subscriptions/:id' },
  list_client_subscriptions: { title: 'List a client\'s subscriptions', description: 'Subscriptions of one client.' + PAGE_NOTE, cls: 'read', method: 'GET', path: '/clients/:clientId/subscriptions', fields: { status: SUB_STATUS.describe('Only this status.') }, list: true },
  get_client_subscription: { title: 'Get a client\'s subscription', description: 'One subscription of a client.', cls: 'read', method: 'GET', path: '/clients/:clientId/subscriptions/:id' },
  preview_subscription_rights: {
    title: 'Preview subscription rights',
    description: 'Shows what a plan, module or status change would grant, without saving. Give exactly one of subscriptionId or clientId in request.',
    cls: 'read',
    method: 'POST',
    path: '/subscriptions/preview',
    fields: { request: obj('Body: subscriptionId or clientId, planId, extraModules, removedModules, limitOverrides, status.') },
    required: ['request'],
    raw: 'request',
  },
  create_subscription: {
    title: 'Create a subscription',
    description: 'Creates a subscription for a client on a plan.',
    cls: 'sensitive',
    method: 'POST',
    path: '/clients/:clientId/subscriptions',
    fields: { ...SUB_GRANT, status: SUB_STATUS.describe('Initial status.') },
    required: ['planId', 'status', 'currentPeriodStart', 'currentPeriodEnd'],
  },
  update_subscription: {
    title: 'Change plan, modules, limits or period of a subscription',
    description:
      'Changes the given grant fields or the period dates of a subscription. Read the subscription first (get_client_subscription): ' +
      'changing planId needs expectedPlanId (the plan you read) and changing currentPeriodEnd needs expectedPeriodEnd (the end you read), ' +
      'otherwise the API refuses. Use extend_period to prolong, set_subscription_status for status, set_subscription_discount for discount.',
    cls: 'sensitive',
    method: 'PATCH',
    path: '/clients/:clientId/subscriptions/:id',
    fields: {
      ...SUB_GRANT,
      expectedPlanId: s('planId as read from the subscription; required when planId changes.', 64),
      expectedPeriodEnd: iso('currentPeriodEnd as read from the subscription; required when currentPeriodEnd changes'),
      reason: s('Why, for the audit trail.', 500),
    },
    before: '/clients/:clientId/subscriptions/:id',
  },
  set_subscription_status: {
    title: 'Suspend, cancel or reactivate a subscription',
    description:
      'Sets the status of a subscription (suspended, cancelled, active, past_due, trial). Read the subscription first: expectedStatus must be the status you read, ' +
      'so a stale view is refused. A reason is needed (the API demands it for suspending and cancelling). Cancelling cannot be undone.',
    cls: 'sensitive',
    method: 'PATCH',
    path: '/clients/:clientId/subscriptions/:id',
    fields: {
      status: SUB_STATUS.describe('New status.'),
      expectedStatus: SUB_STATUS.describe('Status as read from the subscription.'),
      reason: s('Why the status changes, for the audit trail.', 500),
    },
    required: ['status', 'expectedStatus', 'reason'],
    before: '/clients/:clientId/subscriptions/:id',
  },
  set_subscription_discount: {
    title: 'Set the discount of a subscription',
    description: 'Sets discountPercent (0 to 100) and optionally discountUntil. 0 removes the discount.',
    cls: 'sensitive',
    method: 'PATCH',
    path: '/clients/:clientId/subscriptions/:id',
    fields: { discountPercent: z.number().min(0).max(100).describe('Discount in percent, 0 to 100 with at most two decimals.'), discountUntil: iso('Discount valid until').nullable() },
    required: ['discountPercent'],
    before: '/clients/:clientId/subscriptions/:id',
  },
  extend_period: {
    title: 'Extend the period of a subscription',
    description: 'Adds days to the current period (trial or paid). expectedPeriodEnd must be the currentPeriodEnd you read from get_subscription, so a stale view is refused.',
    cls: 'sensitive',
    method: 'POST',
    path: '/subscriptions/:id/extend',
    fields: { days: int('Days to add, 1 to 366.', 1, 366), expectedPeriodEnd: iso('currentPeriodEnd as read from get_subscription'), reason: s('Why, for the audit trail.', 500) },
    required: ['days', 'expectedPeriodEnd'],
    before: '/subscriptions/:id',
  },
  issue_owner_invite: {
    title: 'Issue an owner invitation',
    description: 'Creates a one-time invitation code for the customer\'s owner account. The code is shown once.',
    cls: 'sensitive',
    method: 'POST',
    path: '/subscriptions/:subscriptionId/owner-invite',
    fields: { email: s('Owner email address.', 254) },
    required: ['email'],
    totp: true,
  },

  // ---------------------------------------------------------------- installations and fleet
  list_installations: {
    title: 'List installations',
    description: 'Installations with filters.' + PAGE_NOTE,
    cls: 'read',
    method: 'GET',
    path: '/installations',
    fields: {
      clientId: s('Only this client.', 64),
      subscriptionId: s('Only this subscription.', 64),
      productId: s('Only this product.', 64),
      status: s('Installation status.', 20),
      licenceState: s('Licence state filter.', 30),
    },
    list: true,
  },
  get_installation: { title: 'Get an installation', description: 'One installation.', cls: 'read', method: 'GET', path: '/installations/:id' },
  create_installation_code: {
    title: 'Create an installation and its activation code',
    description: 'Creates an installation under a subscription and returns a one-time activation code, shown once.',
    cls: 'sensitive',
    method: 'POST',
    path: '/subscriptions/:subscriptionId/installations',
    fields: { kind: z.enum(['on_prem', 'hosted']).describe('Installation kind.'), name: s('Installation name.', 200) },
    required: ['kind', 'name'],
  },
  revoke_installation: {
    title: 'Revoke an installation',
    description: 'Revokes an installation: it loses its licence. Cannot be undone.',
    cls: 'sensitive',
    method: 'POST',
    path: '/installations/:id/revoke',
    fields: { reason: s('Why it is revoked.', 500) },
    required: ['reason'],
    totp: true,
    before: '/installations/:id',
  },
  set_installation_channel: {
    title: 'Set the update channel of an installation',
    description: 'Moves an installation to the stable or beta release channel.',
    cls: 'sensitive',
    method: 'PATCH',
    path: '/installations/:id/channel',
    fields: { channel: z.enum(['stable', 'beta']).describe('Release channel.') },
    required: ['channel'],
    before: '/installations/:id',
  },
  list_fleet: {
    title: 'Fleet overview',
    description: 'Installations with health state and warnings.' + PAGE_NOTE,
    cls: 'read',
    method: 'GET',
    path: '/fleet',
    fields: { productId: s('Only this product.', 64), state: s('State filter, default all.', 30), warning: s('Warning filter.', 64) },
    list: true,
  },
  get_fleet_installation: { title: 'Fleet details of an installation', description: 'Health details of one installation.', cls: 'read', method: 'GET', path: '/fleet/:installationId' },
  list_heartbeats: { title: 'Heartbeats of an installation', description: 'Recent heartbeats.' + PAGE_NOTE, cls: 'read', method: 'GET', path: '/installations/:id/heartbeats', list: true },
  list_heartbeats_daily: {
    title: 'Daily heartbeats of an installation',
    description: 'Heartbeats aggregated per day.' + PAGE_NOTE,
    cls: 'read',
    method: 'GET',
    path: '/installations/:id/heartbeats/daily',
    fields: { days: s('Number of days.', 4) },
    list: true,
  },
  list_silent_events: { title: 'Silent installation events', description: 'Installations that stopped reporting.' + PAGE_NOTE, cls: 'read', method: 'GET', path: '/silent-events', fields: { installationId: s('Only this installation.', 64) }, list: true },
  list_crash_reports: {
    title: 'Crash reports',
    description: 'Crash reports sent by installations.' + PAGE_NOTE,
    cls: 'read',
    method: 'GET',
    path: '/crash-reports',
    fields: { productId: s('Only this product.', 64), installationId: s('Only this installation.', 64) },
    list: true,
  },
  get_crash_report: { title: 'Get a crash report', description: 'One crash report.', cls: 'read', method: 'GET', path: '/crash-reports/:id' },

  // ---------------------------------------------------------------- releases
  list_releases: { title: 'List releases', description: 'Published releases.' + PAGE_NOTE, cls: 'read', method: 'GET', path: '/releases', fields: { productId: s('Only this product.', 64), channel: s('stable or beta.', 10) }, list: true },
  list_release_targets: { title: 'List release targets', description: 'Which release is offered to which installation or channel.' + PAGE_NOTE, cls: 'read', method: 'GET', path: '/release-targets', fields: { productId: s('Only this product.', 64) }, list: true },
  set_release_target: {
    title: 'Set a release target',
    description: 'Offers a release to an installation or to a channel, optionally inside a time window.',
    cls: 'sensitive',
    method: 'POST',
    path: '/release-targets',
    fields: {
      releaseId: s('Release identifier.', 64),
      installationId: s('Target installation (or give channel).', 64),
      channel: z.enum(['stable', 'beta']).describe('Target channel (or give installationId; exactly one of the two).'),
      windowStart: s('Window start.', 40),
      windowEnd: s('Window end.', 40),
      windowTz: s('Window time zone.', 64),
    },
    required: ['releaseId'],
  },
  clear_release_target: { title: 'Clear a release target', description: 'Removes a release target.', cls: 'sensitive', method: 'DELETE', path: '/release-targets/:id' },

  // ---------------------------------------------------------------- service tokens, signing keys
  list_service_tokens: { title: 'List service tokens', description: 'Service tokens of a product (no secrets).' + PAGE_NOTE, cls: 'read', method: 'GET', path: '/products/:productId/service-tokens', list: true },
  revoke_service_token: {
    title: 'Revoke a service token',
    description: 'Revokes a service token: whoever holds it is locked out.',
    cls: 'sensitive',
    method: 'DELETE',
    path: '/products/:productId/service-tokens/:tokenId',
    totp: true,
  },
  list_signing_keys: { title: 'List signing keys', description: 'Licence signing keys (public data).', cls: 'read', method: 'GET', path: '/keys' },
  rotate_signing_key: {
    title: 'Rotate the signing key',
    description: 'Creates a new licence signing key and makes it the active one.',
    cls: 'sensitive',
    method: 'POST',
    path: '/keys/rotate',
    totp: true,
    before: '/keys',
  },
  revoke_signing_key: {
    title: 'Revoke a signing key',
    description: 'Revokes a signing key: licences signed with it stop being trusted.',
    cls: 'sensitive',
    method: 'POST',
    path: '/keys/:keyId/revoke',
    totp: true,
    before: '/keys',
  },

  // ---------------------------------------------------------------- operators
  list_operators: { title: 'List operators', description: 'Operators and their roles.' + PAGE_NOTE, cls: 'read', method: 'GET', path: '/operators', list: true },
  get_operator: { title: 'Get an operator', description: 'One operator.', cls: 'read', method: 'GET', path: '/operators/:id' },
  update_operator: {
    title: 'Change roles or status of an operator',
    description: 'Changes the roles or the status (for example disabled) of an operator.',
    cls: 'sensitive',
    method: 'PATCH',
    path: '/operators/:id',
    fields: { roles: strList('Role names.'), status: z.enum(['active', 'disabled']).describe('Operator status.') },
    totp: true,
    before: '/operators/:id',
  },

  // ---------------------------------------------------------------- billing
  list_invoices: {
    title: 'List invoices',
    description: 'Invoices.' + PAGE_NOTE,
    cls: 'read',
    method: 'GET',
    path: '/invoices',
    fields: { clientId: s('Only this client.', 64), status: s('Invoice status.', 20), overdue: s('true for overdue only.', 5), sef: s('SEF state filter.', 30) },
    list: true,
  },
  get_invoice: { title: 'Get an invoice', description: 'One invoice with lines.', cls: 'read', method: 'GET', path: '/invoices/:id' },
  create_invoice: {
    title: 'Issue an invoice',
    description: 'Issues an invoice for a subscription (mode next or renew).',
    cls: 'sensitive',
    method: 'POST',
    path: '/invoices',
    fields: { subscriptionId: s('Subscription identifier.', 64), mode: z.enum(['next', 'renew']).describe('next or renew.'), force: bool('Issue even when the API warns.') },
    required: ['subscriptionId', 'mode'],
  },
  void_invoice: {
    title: 'Void an invoice',
    description: 'Voids an issued invoice. Needs a reason.',
    cls: 'sensitive',
    method: 'POST',
    path: '/invoices/:id/void',
    fields: { reason: s('Why it is voided.', 500) },
    required: ['reason'],
    totp: true,
    before: '/invoices/:id',
  },
  retry_invoice_delivery: {
    title: 'Retry invoice delivery',
    description: 'Sends an invoice again through a channel (sef, pdf or email).',
    cls: 'sensitive',
    method: 'POST',
    path: '/invoices/:id/retry-delivery',
    fields: { channel: z.enum(['sef', 'pdf', 'email']).describe('Delivery channel.'), confirmDuplicateRisk: bool('Accept the risk of a duplicate.') },
    required: ['channel'],
  },
  list_credit_notes: { title: 'List credit notes', description: 'Credit notes.' + PAGE_NOTE, cls: 'read', method: 'GET', path: '/credit-notes', fields: { invoiceId: s('Only this invoice.', 64) }, list: true },
  get_credit_note: { title: 'Get a credit note', description: 'One credit note.', cls: 'read', method: 'GET', path: '/credit-notes/:id' },
  create_credit_note: {
    title: 'Issue a credit note',
    description: 'Issues a credit note against an invoice.',
    cls: 'sensitive',
    method: 'POST',
    path: '/invoices/:id/credit-notes',
    fields: { amountMinor: money('Amount in minor units.'), reason: s('Reason.', 500) },
    required: ['amountMinor', 'reason'],
    totp: true,
    before: '/invoices/:id',
  },
  list_payments: { title: 'List payments', description: 'Payments.' + PAGE_NOTE, cls: 'read', method: 'GET', path: '/payments', fields: { clientId: s('Only this client.', 64), status: s('Payment status.', 20) }, list: true },
  get_payment: { title: 'Get a payment', description: 'One payment with allocations.', cls: 'read', method: 'GET', path: '/payments/:id' },
  create_payment: {
    title: 'Record a payment',
    description: 'Records a received payment, optionally allocated to invoices.',
    cls: 'sensitive',
    method: 'POST',
    path: '/payments',
    fields: {
      clientId: s('Client identifier.', 64),
      amountMinor: money('Amount in minor units (para). For RSD only; leave out for EUR.'),
      eurMinor: money('Amount in EUR cents. For EUR only.'),
      nbsRate: s('NBS exchange rate. For EUR only.', 30),
      currency: z.enum(['RSD', 'EUR']).describe('Currency of the payment.'),
      receivedOn: s('Date received (YYYY-MM-DD).', 10),
      reference: s('Payment reference.', 200),
      note: z.string().max(500).describe('Note.'),
      allocations: z.array(z.object({ invoiceId: s('Invoice identifier.', 64), amountMinor: money('Amount in minor units.') }).strict()).max(50).describe('Allocations to invoices.'),
      force: bool('Record even when the API warns.'),
    },
    required: ['clientId', 'currency', 'receivedOn'],
  },
  allocate_payment: {
    title: 'Allocate a payment to an invoice',
    description: 'Allocates part of a payment to an invoice.',
    cls: 'sensitive',
    method: 'POST',
    path: '/payments/:id/allocations',
    fields: { invoiceId: s('Invoice identifier.', 64), amountMinor: money('Amount in minor units.') },
    required: ['invoiceId', 'amountMinor'],
    before: '/payments/:id',
  },
  reverse_payment: {
    title: 'Reverse a payment',
    description: 'Reverses a recorded payment. Needs a reason.',
    cls: 'sensitive',
    method: 'POST',
    path: '/payments/:id/reverse',
    fields: { reason: s('Why it is reversed.', 500) },
    required: ['reason'],
    totp: true,
    before: '/payments/:id',
  },
  list_bank_imports: { title: 'List bank imports', description: 'Imported bank statements.' + PAGE_NOTE, cls: 'read', method: 'GET', path: '/bank-imports', fields: { status: s('Import status.', 20) }, list: true },
  list_bank_import_lines: { title: 'Lines of a bank import', description: 'Statement lines of one import.' + PAGE_NOTE, cls: 'read', method: 'GET', path: '/bank-imports/:id/lines', list: true },
  create_bank_import: {
    title: 'Import a bank statement',
    description: 'Uploads a bank statement as text (content) or base64 (contentBase64).',
    cls: 'write',
    method: 'POST',
    path: '/bank-imports',
    fields: { filename: s('File name.', 200), content: z.string().max(1_000_000).describe('Statement text.'), contentBase64: z.string().max(1_400_000).describe('Statement as base64.') },
    required: ['filename'],
  },
  ignore_bank_line: { title: 'Ignore a bank statement line', description: 'Marks a statement line as ignored. An ignored line cannot be posted afterwards.', cls: 'sensitive', method: 'POST', path: '/bank-imports/:id/lines/:lineId/ignore' },
  post_bank_line: {
    title: 'Post a bank line as a payment',
    description: 'Turns a statement line into a payment for a client, optionally allocated to invoices.',
    cls: 'sensitive',
    method: 'POST',
    path: '/bank-imports/:id/lines/:lineId/post',
    fields: {
      clientId: s('Client identifier.', 64),
      allocations: z.array(z.object({ invoiceId: s('Invoice identifier.', 64), amountMinor: money('Amount in minor units.') }).strict()).max(50).describe('Allocations to invoices.'),
    },
    required: ['clientId'],
  },
  post_exact_bank_lines: {
    title: 'Post all exactly matched bank lines',
    description: 'Posts every statement line that matches an open invoice exactly. Pass nextAfter from a previous answer to continue.',
    cls: 'sensitive',
    method: 'POST',
    path: '/bank-imports/:id/post-exact',
    fields: { after: s('Continue after this line number.', 9) },
    query: ['after'],
  },
};

function pathParamsOf(path: string): string[] {
  return [...path.matchAll(/:(\w+)/g)].map((m) => m[1]);
}

export function build(name: string, spec: Spec): ToolDef {
  const pathParams = pathParamsOf(spec.path);
  const raw = spec.fields ?? {};
  const required = new Set(spec.required ?? []);
  const fields: Record<string, ZodTypeAny> = {};
  for (const [k, v] of Object.entries(raw)) fields[k] = required.has(k) ? v : v.optional();
  const names = Object.keys(fields);
  const query = spec.query ?? (spec.method === 'GET' ? names : []);
  const body = spec.raw ? [] : names.filter((n) => !query.includes(n));
  return {
    name,
    title: spec.title,
    description: spec.description,
    cls: spec.cls,
    method: spec.method,
    path: spec.path,
    pathParams,
    query,
    body,
    fixedBody: spec.fixed,
    rawBodyField: spec.raw,
    fields,
    list: spec.list === true,
    totp: spec.totp === true,
    before: spec.before,
    redact: spec.redact ?? [],
    ...(spec.strip ? { strip: spec.strip } : {}),
    ...(spec.beforeKeys ? { beforeKeys: spec.beforeKeys } : {}),
    ...(spec.beforeQuery ? { beforeQuery: spec.beforeQuery } : {}),
    ...(spec.beforeView ? { beforeView: spec.beforeView } : {}),
    ...(spec.notice ? { notice: spec.notice } : {}),
    ...(spec.lookups ? { lookups: spec.lookups } : {}),
    ...(spec.pos ? { pos: spec.pos } : {}),
    ...(spec.hotel ? { hotel: spec.hotel } : {}),
    ...(spec.maxItems ? { maxItems: spec.maxItems } : {}),
  };
}

export const TOOLS: ToolDef[] = Object.entries(SPECS).map(([name, spec]) => build(name, spec));

export const toolByName = (name: string): ToolDef | undefined => TOOLS.find((t) => t.name === name);

// Full input shape of a tool: path parameters, own fields, paging, totp and the confirmation token.
export function shapeOf(tool: ToolDef): Record<string, ZodTypeAny> {
  const shape: Record<string, ZodTypeAny> = {};
  if (tool.pos && !tool.pos.local) shape.restaurant = z.string().min(1).max(100).describe('Restaurant name, as listed by list_pos_restaurants (case does not matter; a unique part of the name is enough).');
  if (tool.hotel && !tool.hotel.local) shape.hotel = z.string().min(1).max(100).describe('Hotel name, as listed by list_hotels (case does not matter; a unique part of the name is enough).');
  for (const p of tool.pathParams) {
    shape[p] = z.string().regex(PATH_PARAM_RE).describe(PARAM_HELP[p] ?? 'Identifier.');
  }
  Object.assign(shape, tool.fields);
  if (tool.list) {
    shape.limit = z.number().int().min(1).max(MAX_LIST_LIMIT).optional().describe(`Page size, 1 to ${MAX_LIST_LIMIT}, default ${DEFAULT_LIST_LIMIT}.`);
    shape.cursor = z.string().max(500).optional().describe('nextCursor from the previous page.');
  }
  if (tool.totp) {
    shape.totp = z
      .string()
      .regex(/^\d{6}$/)
      .optional()
      .describe('Current 6-digit code from the operator\'s authenticator app. The API requires it for this action; the human supplies it.');
  }
  if (tool.cls === 'sensitive') {
    shape.confirm_token = z
      .string()
      .max(200)
      .optional()
      .describe('Leave out on the first call: the answer is a preview and a confirm_token. Repeat the call with identical parameters and that token to execute.');
  }
  return shape;
}
