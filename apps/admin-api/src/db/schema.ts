// Drizzle mirror of src/db/migrations/*.sql. SQL is the source of truth for
// constraints; this file mirrors columns only (names, types, nullability) to
// give typed queries, and schema.spec.ts fails when those drift.
import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  customType,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const citext = customType<{ data: string }>({ dataType: () => 'citext' });
const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

const id = () => uuid('id').primaryKey().defaultRandom();
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const ts = (name: string) => timestamp(name, { withTimezone: true });

export const operator = pgTable('operator', {
  id: id(),
  createdAt: createdAt(),
  email: citext('email').notNull().unique(),
  displayName: text('display_name').notNull(),
  passwordHash: text('password_hash').notNull(),
  // phase 1a: plaintext - encryption at rest planned
  totpSecret: text('totp_secret'),
  // Newest TOTP time step already used (replay guard, see 0002_totp_last_step.sql).
  totpLastStep: bigint('totp_last_step', { mode: 'number' }),
  // Wrong X-TOTP codes in the current window, and until when TOTP checks are refused (migration 0024).
  totpFailCount: integer('totp_fail_count').notNull().default(0),
  totpFailWindowStart: ts('totp_fail_window_start'),
  totpLockedUntil: ts('totp_locked_until'),
  status: text('status').notNull().default('active'),
});

export const role = pgTable('role', {
  id: id(),
  createdAt: createdAt(),
  key: text('key').notNull().unique(),
});

export const permission = pgTable('permission', {
  id: id(),
  createdAt: createdAt(),
  key: text('key').notNull().unique(),
});

export const rolePermission = pgTable(
  'role_permission',
  {
    roleId: uuid('role_id').notNull().references(() => role.id),
    permissionId: uuid('permission_id').notNull().references(() => permission.id),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.roleId, t.permissionId] })],
);

export const operatorRole = pgTable(
  'operator_role',
  {
    operatorId: uuid('operator_id').notNull().references(() => operator.id),
    roleId: uuid('role_id').notNull().references(() => role.id),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.operatorId, t.roleId] })],
);

export const operatorSession = pgTable(
  'operator_session',
  {
    id: id(),
    createdAt: createdAt(),
    operatorId: uuid('operator_id').notNull().references(() => operator.id),
    tokenHash: bytea('token_hash').notNull().unique(),
    expiresAt: ts('expires_at').notNull(),
    // Hard ceiling from login; renewal moves expires_at but never this.
    absoluteExpiresAt: ts('absolute_expires_at').notNull(),
    revokedAt: ts('revoked_at'),
  },
  (t) => [index('operator_session_operator_idx').on(t.operatorId)],
);

// Migration 0022. Only the SHA-256 of the key is kept.
export const apiKey = pgTable(
  'api_key',
  {
    id: id(),
    createdAt: createdAt(),
    operatorId: uuid('operator_id').notNull().references(() => operator.id),
    name: text('name').notNull(),
    keyHash: bytea('key_hash').notNull().unique(),
    keyPrefix: text('key_prefix').notNull(),
    scope: text('scope').array().notNull(),
    expiresAt: ts('expires_at').notNull(),
    revokedAt: ts('revoked_at'),
    lastUsedAt: ts('last_used_at'),
    // Wrong X-TOTP codes sent with this key, for its whole life; the 5th revokes it (migration 0025).
    totpFailCount: integer('totp_fail_count').notNull().default(0),
    // The operator's permissions when the key was made (migration 0026); the key never uses more than these.
    permissions: text('permissions').array().notNull().default(sql`'{}'`),
  },
  (t) => [index('api_key_operator_idx').on(t.operatorId)],
);

export const auditEvent = pgTable(
  'audit_event',
  {
    id: id(),
    createdAt: createdAt(),
    actorType: text('actor_type').notNull(),
    actorId: uuid('actor_id'),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id'),
    before: jsonb('before'),
    after: jsonb('after'),
    ip: text('ip'),
    // Insert order, see 0003_audit_seq.sql; the audit list sorts on it.
    seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity().notNull(),
  },
  (t) => [
    unique('audit_event_seq_key').on(t.seq),
    index('audit_event_entity_idx').on(t.entityType, t.entityId),
    index('audit_event_created_idx').on(t.createdAt),
  ],
);

export const client = pgTable('client', {
  id: id(),
  createdAt: createdAt(),
  // Stable number shown as the first six digits of the payment reference (migration 0015).
  clientNumber: integer('client_number').generatedByDefaultAsIdentity().notNull(),
  name: text('name').notNull(),
  legalName: text('legal_name'),
  pib: text('pib'),
  registrationNumber: text('registration_number'),
  address: text('address'),
  contactEmail: text('contact_email'),
  sefId: text('sef_id'),
  status: text('status').notNull().default('active'),
  notes: text('notes'),
});

export const product = pgTable('product', {
  id: id(),
  createdAt: createdAt(),
  key: text('key').notNull().unique(),
  name: text('name').notNull(),
  status: text('status').notNull().default('active'),
  defaultExpiryMode: text('default_expiry_mode').notNull().default('hard_lock'),
  deliveryKinds: text('delivery_kinds').array().notNull().default(sql`ARRAY['on_prem', 'hosted']::text[]`),
  leaseDays: integer('lease_days').notNull().default(30),
  graceDays: integer('grace_days').notNull().default(7),
});

export const productManifest = pgTable('product_manifest', {
  id: id(),
  createdAt: createdAt(),
  productId: uuid('product_id').notNull().references(() => product.id),
  version: text('version').notNull(),
  content: jsonb('content').notNull(),
});

export const productModule = pgTable('product_module', {
  id: id(),
  createdAt: createdAt(),
  productId: uuid('product_id').notNull().references(() => product.id),
  key: text('key').notNull(),
  name: text('name').notNull(),
  dependsOn: text('depends_on').array().notNull().default(sql`'{}'`),
  core: boolean('core').notNull().default(false),
  remoteToggle: boolean('remote_toggle').notNull().default(false),
  requiredByProfile: text('required_by_profile').array().notNull().default(sql`'{}'`),
  deprecated: boolean('deprecated').notNull().default(false),
});

export const productLimitType = pgTable('product_limit_type', {
  id: id(),
  createdAt: createdAt(),
  productId: uuid('product_id').notNull().references(() => product.id),
  key: text('key').notNull(),
  name: text('name').notNull(),
  unit: text('unit').notNull(),
  deprecated: boolean('deprecated').notNull().default(false),
});

export const plan = pgTable(
  'plan',
  {
    id: id(),
    createdAt: createdAt(),
    productId: uuid('product_id').notNull().references(() => product.id),
    name: text('name').notNull(),
    modules: text('modules').array().notNull().default(sql`'{}'`),
    limits: jsonb('limits').notNull().default(sql`'{}'`),
    priceMinor: bigint('price_minor', { mode: 'number' }).notNull(),
    currency: text('currency').notNull(),
    period: text('period').notNull(),
    trialDays: integer('trial_days').notNull().default(0),
    active: boolean('active').notNull().default(true),
  },
  (t) => [index('plan_product_idx').on(t.productId)],
);

export const subscription = pgTable(
  'subscription',
  {
    id: id(),
    createdAt: createdAt(),
    clientId: uuid('client_id').notNull().references(() => client.id),
    productId: uuid('product_id').notNull().references(() => product.id),
    planId: uuid('plan_id').notNull(),
    extraModules: text('extra_modules').array().notNull().default(sql`'{}'`),
    removedModules: text('removed_modules').array().notNull().default(sql`'{}'`),
    limitOverrides: jsonb('limit_overrides').notNull().default(sql`'{}'`),
    status: text('status').notNull(),
    currentPeriodStart: ts('current_period_start').notNull(),
    currentPeriodEnd: ts('current_period_end').notNull(),
    cancelAt: ts('cancel_at'),
    // Migration 0023. numeric(5,2) in the database (a string here); 0 to 100, data only while billing is off.
    discountPercent: numeric('discount_percent', { mode: 'string' }).notNull().default('0'),
    discountUntil: ts('discount_until'),
  },
  (t) => [
    uniqueIndex('subscription_one_live_per_client_product')
      .on(t.clientId, t.productId)
      .where(sql`${t.status} <> 'cancelled'`),
  ],
);

export const installation = pgTable(
  'installation',
  {
    id: id(),
    createdAt: createdAt(),
    subscriptionId: uuid('subscription_id').notNull().references(() => subscription.id),
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    publicKey: text('public_key'),
    status: text('status').notNull().default('pending'),
    version: text('version'),
    lastHeartbeatAt: ts('last_heartbeat_at'),
    releaseChannel: text('release_channel').notNull().default('stable'),
    protocolVersion: integer('protocol_version'),
    lastBackupAt: ts('last_backup_at'),
    lastUpdateResult: jsonb('last_update_result'),
    // Written only by the worker's silent sweep; the live predicate in fleet/silent.ts decides "silent" for readers.
    silentSince: ts('silent_since'),
    // Highest heartbeat `seq` accepted; null until a client sends one.
    lastHeartbeatSeq: bigint('last_heartbeat_seq', { mode: 'number' }),
  },
  (t) => [index('installation_subscription_idx').on(t.subscriptionId)],
);

export const activationCode = pgTable(
  'activation_code',
  {
    id: id(),
    createdAt: createdAt(),
    installationId: uuid('installation_id').notNull().references(() => installation.id),
    codeHash: bytea('code_hash').notNull().unique(),
    expiresAt: ts('expires_at').notNull(),
    usedAt: ts('used_at'),
  },
  (t) => [index('activation_code_installation_idx').on(t.installationId)],
);

// One-time invite for a child product's account owner; see 0008_owner_invite.sql.
export const ownerInvite = pgTable(
  'owner_invite',
  {
    id: id(),
    createdAt: createdAt(),
    subscriptionId: uuid('subscription_id').notNull().references(() => subscription.id),
    email: text('email').notNull(),
    codeHash: bytea('code_hash').notNull().unique(),
    expiresAt: ts('expires_at').notNull(),
    usedAt: ts('used_at'),
    // Superseded by a newer invite, or locked after too many wrong codes; see 0009_owner_invite_attempts.sql.
    voidedAt: ts('voided_at'),
    failedAttempts: integer('failed_attempts').notNull().default(0),
  },
  (t) => [
    index('owner_invite_subscription_idx').on(t.subscriptionId, t.createdAt.desc()),
    uniqueIndex('owner_invite_one_live_idx')
      .on(t.subscriptionId)
      .where(sql`used_at IS NULL AND voided_at IS NULL`),
  ],
);

export const license = pgTable('license', {
  id: id(),
  createdAt: createdAt(),
  installationId: uuid('installation_id').notNull().references(() => installation.id),
  revision: integer('revision').notNull(),
  payload: jsonb('payload').notNull(),
  envelope: jsonb('envelope').notNull(),
  keyId: text('key_id').notNull().references(() => signingKey.keyId),
  issuedAt: ts('issued_at').notNull(),
  validUntil: ts('valid_until').notNull(),
});

export const signingKey = pgTable('signing_key', {
  id: id(),
  createdAt: createdAt(),
  keyId: text('key_id').notNull().unique(),
  publicKey: text('public_key').notNull(),
  activeFrom: ts('active_from').notNull(),
  activeUntil: ts('active_until'),
  // When the key leaves the published set; see 0005_signing_key_retire_after.sql.
  retireAfter: ts('retire_after'),
  status: text('status').notNull().default('active'),
});

export const keySet = pgTable('key_set', {
  id: id(),
  createdAt: createdAt(),
  issuedAt: ts('issued_at').notNull().unique(),
  envelope: jsonb('envelope').notNull(),
});

export const serviceToken = pgTable('service_token', {
  id: id(),
  createdAt: createdAt(),
  productId: uuid('product_id').notNull().references(() => product.id),
  role: text('role').notNull(),
  name: text('name').notNull(),
  tokenHash: bytea('token_hash').notNull().unique(),
  revokedAt: ts('revoked_at'),
});

export const requestNonce = pgTable(
  'request_nonce',
  {
    installationId: uuid('installation_id').notNull().references(() => installation.id),
    nonce: text('nonce').notNull(),
    seenAt: ts('seen_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.installationId, t.nonce] })],
);

export const outboxEvent = pgTable('outbox_event', {
  id: id(),
  createdAt: createdAt(),
  seq: bigserial('seq', { mode: 'number' }).notNull().unique(),
  kind: text('kind').notNull(),
  payload: jsonb('payload').notNull(),
  processedAt: ts('processed_at'),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  lastAttemptAt: ts('last_attempt_at'),
});

export const subscriptionChange = pgTable('subscription_change', {
  id: id(),
  createdAt: createdAt(),
  seq: bigserial('seq', { mode: 'number' }).notNull().unique(),
  productId: uuid('product_id').notNull().references(() => product.id),
  clientId: uuid('client_id').notNull().references(() => client.id),
  subscriptionId: uuid('subscription_id').notNull(),
  kind: text('kind').notNull(),
});

export const heartbeat = pgTable('heartbeat', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  installationId: uuid('installation_id').notNull().references(() => installation.id),
  receivedAt: ts('received_at').notNull().defaultNow(),
  version: text('version').notNull(),
  protocolVersion: integer('protocol_version'),
  uptimeSec: bigint('uptime_sec', { mode: 'number' }),
  services: jsonb('services'),
  lastBackupAt: ts('last_backup_at'),
  errorCount: integer('error_count'),
  updateResult: jsonb('update_result'),
  metrics: jsonb('metrics').notNull().default({}),
  metricsDropped: integer('metrics_dropped').notNull().default(0),
});

export const heartbeatDaily = pgTable(
  'heartbeat_daily',
  {
    installationId: uuid('installation_id').notNull().references(() => installation.id),
    day: date('day', { mode: 'string' }).notNull(),
    beats: integer('beats').notNull(),
    errorCount: integer('error_count').notNull().default(0),
    lastVersion: text('last_version').notNull(),
    lastBackupAt: ts('last_backup_at'),
  },
  (t) => [primaryKey({ columns: [t.installationId, t.day] })],
);

export const silentEvent = pgTable('silent_event', {
  id: id(),
  createdAt: createdAt(),
  installationId: uuid('installation_id').notNull().references(() => installation.id),
  kind: text('kind').notNull(),
  lastHeartbeatAt: ts('last_heartbeat_at'),
  notifyError: text('notify_error'),
});

export const release = pgTable('release', {
  id: id(),
  createdAt: createdAt(),
  productId: uuid('product_id').notNull().references(() => product.id),
  version: text('version').notNull(),
  channel: text('channel').notNull(),
  artifacts: jsonb('artifacts').notNull(),
  protocolMin: integer('protocol_min').notNull(),
  protocolMax: integer('protocol_max').notNull(),
  manifest: jsonb('manifest'),
  notes: text('notes').notNull().default(''),
  publishedBy: uuid('published_by').references(() => serviceToken.id),
});

export const releaseTarget = pgTable('release_target', {
  id: id(),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  productId: uuid('product_id').notNull().references(() => product.id),
  installationId: uuid('installation_id').references(() => installation.id),
  channel: text('channel'),
  releaseId: uuid('release_id').notNull().references(() => release.id),
  windowStart: text('window_start'),
  windowEnd: text('window_end'),
  windowTz: text('window_tz').notNull().default('Europe/Belgrade'),
  createdBy: uuid('created_by').notNull().references(() => operator.id),
});

export const crashReport = pgTable('crash_report', {
  id: id(),
  createdAt: createdAt(),
  installationId: uuid('installation_id').notNull().references(() => installation.id),
  product: text('product').notNull(),
  version: text('version').notNull(),
  occurredAt: ts('occurred_at').notNull(),
  message: text('message').notNull(),
  stack: text('stack'),
  context: jsonb('context').notNull().default({}),
  // Client idempotency key; unique per installation (NULLs are distinct).
  reportId: uuid('report_id'),
}, (t) => [uniqueIndex('crash_report_installation_report_id_idx').on(t.installationId, t.reportId)]);

// ---- Phase 4 billing (0014_billing.sql). Money is bigint minor units, dates are 'YYYY-MM-DD' strings. ----

export const invoiceNumberCounter = pgTable('invoice_number_counter', {
  year: integer('year').primaryKey(),
  last: integer('last').notNull(),
});

export const invoice = pgTable('invoice', {
  id: id(),
  createdAt: createdAt(),
  number: text('number').notNull().unique(),
  reference: text('reference').notNull().unique(),
  clientId: uuid('client_id').notNull().references(() => client.id),
  subscriptionId: uuid('subscription_id').notNull().references(() => subscription.id),
  periodStart: ts('period_start').notNull(),
  periodEnd: ts('period_end').notNull(),
  issueDate: date('issue_date', { mode: 'string' }).notNull(),
  dueDate: date('due_date', { mode: 'string' }).notNull(),
  currency: text('currency').notNull(),
  vatRateBp: integer('vat_rate_bp').notNull(),
  vatNote: text('vat_note'),
  netMinor: bigint('net_minor', { mode: 'number' }).notNull(),
  vatMinor: bigint('vat_minor', { mode: 'number' }).notNull(),
  totalMinor: bigint('total_minor', { mode: 'number' }).notNull(),
  status: text('status').notNull().default('issued'),
  paidAt: ts('paid_at'),
  voidedAt: ts('voided_at'),
  voidReason: text('void_reason'),
  buyer: jsonb('buyer').notNull(),
  seller: jsonb('seller').notNull(),
  sefStatus: text('sef_status').notNull(),
  sefId: text('sef_id'),
  sefError: text('sef_error'),
  sefClaimedAt: ts('sef_claimed_at'),
  pdfStatus: text('pdf_status').notNull().default('pending'),
  pdfRef: text('pdf_ref'),
  pdfError: text('pdf_error'),
  pdfClaimedAt: ts('pdf_claimed_at'),
  emailStatus: text('email_status').notNull(),
  emailError: text('email_error'),
  emailClaimedAt: ts('email_claimed_at'),
  createdBy: uuid('created_by').references(() => operator.id),
  // 0017: sum of the invoice's credit notes.
  creditedMinor: bigint('credited_minor', { mode: 'number' }).notNull().default(0),
});

export const creditNoteNumberCounter = pgTable('credit_note_number_counter', {
  year: integer('year').primaryKey(),
  last: integer('last').notNull(),
});

// 0017_credit_note.sql
export const creditNote = pgTable('credit_note', {
  id: id(),
  createdAt: createdAt(),
  number: text('number').notNull().unique(),
  invoiceId: uuid('invoice_id').notNull().references(() => invoice.id),
  clientId: uuid('client_id').notNull().references(() => client.id),
  reason: text('reason').notNull(),
  amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
  // 0018: the gross amount split into tax base and VAT.
  netMinor: bigint('net_minor', { mode: 'number' }).notNull(),
  vatMinor: bigint('vat_minor', { mode: 'number' }).notNull(),
  vatRateBp: integer('vat_rate_bp').notNull(),
  currency: text('currency').notNull(),
  sefStatus: text('sef_status').notNull(),
  sefId: text('sef_id'),
  sefError: text('sef_error'),
  sefClaimedAt: ts('sef_claimed_at'),
  // 0019: how many SEF delivery attempts the worker has made.
  sefAttempts: integer('sef_attempts').notNull().default(0),
  createdBy: uuid('created_by').notNull().references(() => operator.id),
});

export const invoiceLine = pgTable('invoice_line', {
  id: id(),
  invoiceId: uuid('invoice_id').notNull().references(() => invoice.id),
  position: integer('position').notNull(),
  description: text('description').notNull(),
  quantity: integer('quantity').notNull(),
  unitPriceMinor: bigint('unit_price_minor', { mode: 'number' }).notNull(),
  netMinor: bigint('net_minor', { mode: 'number' }).notNull(),
  planId: uuid('plan_id').references(() => plan.id),
});

export const bankImport = pgTable('bank_import', {
  id: id(),
  createdAt: createdAt(),
  createdBy: uuid('created_by').notNull().references(() => operator.id),
  filename: text('filename').notNull(),
  fileSha256: text('file_sha256').notNull().unique(),
  lineCount: integer('line_count').notNull(),
  creditCount: integer('credit_count').notNull(),
  skippedDebits: integer('skipped_debits').notNull(),
  duplicates: integer('duplicates').notNull(),
});

export const bankStatementLine = pgTable('bank_statement_line', {
  id: id(),
  importId: uuid('import_id').notNull().references(() => bankImport.id),
  lineNo: integer('line_no').notNull(),
  bookedOn: date('booked_on', { mode: 'string' }).notNull(),
  amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
  currency: text('currency').notNull(),
  payerName: text('payer_name').notNull().default(''),
  payerAccount: text('payer_account').notNull().default(''),
  reference: text('reference').notNull().default(''),
  purpose: text('purpose').notNull().default(''),
  bankTxId: text('bank_tx_id'),
  fingerprint: text('fingerprint').notNull(),
  status: text('status').notNull(),
  suggestedInvoiceId: uuid('suggested_invoice_id').references(() => invoice.id),
  matchExact: boolean('match_exact').notNull().default(false),
});

export const payment = pgTable('payment', {
  id: id(),
  createdAt: createdAt(),
  clientId: uuid('client_id').notNull().references(() => client.id),
  amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
  currency: text('currency').notNull(),
  receivedOn: date('received_on', { mode: 'string' }).notNull(),
  source: text('source').notNull(),
  bankLineId: uuid('bank_line_id').references(() => bankStatementLine.id),
  reference: text('reference').notNull().default(''),
  note: text('note').notNull().default(''),
  status: text('status').notNull().default('posted'),
  reversedAt: ts('reversed_at'),
  reverseReason: text('reverse_reason'),
  createdBy: uuid('created_by').notNull().references(() => operator.id),
  // 0016: cash paid in EUR. amountMinor is the derived RSD amount; these two are the record of the conversion.
  eurMinor: bigint('eur_minor', { mode: 'number' }),
  // numeric(7,4) in the database; the schema spec compares the bare type name.
  nbsRate: numeric('nbs_rate'),
});

export const paymentAllocation = pgTable(
  'payment_allocation',
  {
    paymentId: uuid('payment_id').notNull().references(() => payment.id),
    invoiceId: uuid('invoice_id').notNull().references(() => invoice.id),
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.paymentId, t.invoiceId] })],
);

export const invoiceNotice = pgTable('invoice_notice', {
  id: id(),
  createdAt: createdAt(),
  invoiceId: uuid('invoice_id').notNull().references(() => invoice.id),
  kind: text('kind').notNull(),
  day: date('day', { mode: 'string' }).notNull(),
  error: text('error'),
});

// One row per worker (id 'worker'), touched by the worker's own heartbeat job; read by GET /health/worker.
export const workerHeartbeat = pgTable('worker_heartbeat', {
  id: text('id').primaryKey(),
  beatAt: ts('beat_at').notNull(),
});

// What the alert channel already told the owner (migration 0021). Read and written with raw SQL by alerts/alert-store.ts.
export const alertState = pgTable('alert_state', {
  key: text('key').primaryKey(),
  sentAtMs: bigint('sent_at_ms', { mode: 'number' }),
  attempts: integer('attempts').notNull().default(0),
  nextTryAtMs: bigint('next_try_at_ms', { mode: 'number' }),
  gaveUp: boolean('gave_up').notNull().default(false),
  claimedUntilMs: bigint('claimed_until_ms', { mode: 'number' }),
  abandonedAtMs: bigint('abandoned_at_ms', { mode: 'number' }),
});
