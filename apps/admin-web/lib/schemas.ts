import { z } from 'zod';

/** Shape of every admin-api error body. */
export const errorBodySchema = z.object({
  code: z.string().optional(),
  message: z.string().optional(),
});

/** `GET /api/auth/me` (the BFF's own route, relaying admin-api `auth/me`). */
export const meSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  roles: z.array(z.string()),
  permissions: z.array(z.string()),
  // Idle deadline, added by the BFF from its ap_session_exp cookie (admin-api does not send it).
  expiresAt: z.string(),
});
export type Me = z.infer<typeof meSchema>;

/** Every list endpoint returns `{ items, nextCursor }`; `nextCursor` is null on the last page. */
export function pageSchema<T extends z.ZodTypeAny>(item: T) {
  return z.object({ items: z.array(item), nextCursor: z.string().nullable() });
}
export type Page<T> = { items: T[]; nextCursor: string | null };

/** `GET /admin/v1/dashboard` (docs/admin-api.md). Counts are integers; `lastRotationAt` is null before the first rotation. */
export const dashboardSchema = z.object({
  clients: z.object({ active: z.number(), archived: z.number() }),
  subscriptions: z.array(
    z.object({
      productKey: z.string(),
      trial: z.number(),
      active: z.number(),
      pastDue: z.number(),
      suspended: z.number(),
    })
  ),
  installations: z.object({
    pending: z.number(),
    active: z.number(),
    revoked: z.number(),
    silent: z.number(),
    silentAfterMinutes: z.number(),
  }),
  outbox: z.object({ pending: z.number(), stuck: z.number() }),
  keys: z.object({ activeKeyId: z.string().nullable(), lastRotationAt: z.string().nullable() }),
  /** Alerts whose last send failed (still retried), the subset that gave up the quick retries, and whether a channel is on at all. */
  alerts: z.object({ channel: z.enum(['on', 'off']), undelivered: z.number(), gaveUp: z.number(), abandoned: z.number() }),
});
export type Dashboard = z.infer<typeof dashboardSchema>;

/** `GET /admin/v1/dashboard/backup`: last verified backup of the Central Admin itself. `configured: false` when the API has no status file set up. */
export const backupStatusSchema = z.object({
  configured: z.boolean(),
  lastSuccessAt: z.string().nullable(),
  ageHours: z.number().nullable(),
  stale: z.boolean(),
  staleAfterHours: z.number(),
});
export type BackupStatus = z.infer<typeof backupStatusSchema>;

/**
 * `GET /admin/v1/dashboard/trends?days=7|30` (docs/admin-api.md). Every array has exactly `days` points, oldest first,
 * the last being today (UTC); `previous` is the same totals the day before the window starts.
 */
export const dashboardTrendsSchema = z.object({
  days: z.union([z.literal(7), z.literal(30)]),
  series: z.object({
    clientsActive: z.array(z.number()),
    subscriptionsLive: z.array(z.number()),
    installationsActive: z.array(z.number()),
  }),
  previous: z.object({ clientsActive: z.number(), subscriptionsLive: z.number(), installationsActive: z.number() }),
  byProduct: z.array(z.object({ productKey: z.string(), name: z.string(), live: z.array(z.number()) })),
});
export type DashboardTrends = z.infer<typeof dashboardTrendsSchema>;

/** One audit event. `before`/`after` are free-form snapshots, so they stay `unknown` and are only displayed. */
export const auditEventSchema = z.object({
  id: z.union([z.string(), z.number()]),
  createdAt: z.string(),
  actorType: z.string(),
  actorId: z.string().nullable(),
  action: z.string(),
  entityType: z.string(),
  entityId: z.string().nullable(),
  before: z.unknown(),
  after: z.unknown(),
  ip: z.string().nullable(),
});
export type AuditEvent = z.infer<typeof auditEventSchema>;
export const auditPageSchema = pageSchema(auditEventSchema);

/** A client as admin-api returns it (create, list item, detail, patch). Optional text fields are null when unset. */
export const clientSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  name: z.string(),
  legalName: z.string().nullable(),
  pib: z.string().nullable(),
  registrationNumber: z.string().nullable(),
  address: z.string().nullable(),
  contactEmail: z.string().nullable(),
  sefId: z.string().nullable(),
  status: z.string(),
  notes: z.string().nullable(),
});
export type Client = z.infer<typeof clientSchema>;
export const clientPageSchema = pageSchema(clientSchema);

/** `GET /admin/v1/subscriptions` item (docs/admin-api.md). */
export const subscriptionListItemSchema = z.object({
  id: z.string(),
  clientId: z.string(),
  clientName: z.string(),
  productId: z.string(),
  productKey: z.string(),
  planId: z.string(),
  planName: z.string(),
  status: z.string(),
  currentPeriodStart: z.string().nullable(),
  currentPeriodEnd: z.string().nullable(),
  installationCount: z.number(),
});
export type SubscriptionListItem = z.infer<typeof subscriptionListItemSchema>;
export const subscriptionPageSchema = pageSchema(subscriptionListItemSchema);

/** `GET /admin/v1/installations` item (docs/admin-api.md). */
export const installationListItemSchema = z.object({
  id: z.string(),
  subscriptionId: z.string(),
  clientId: z.string(),
  clientName: z.string(),
  productKey: z.string(),
  kind: z.string(),
  name: z.string().nullable(),
  status: z.string(),
  version: z.string().nullable(),
  releaseChannel: z.string().nullable(),
  lastHeartbeatAt: z.string().nullable(),
  createdAt: z.string(),
  latestRevision: z.number().nullable(),
  latestValidUntil: z.string().nullable(),
  /** Licence state as the server judged the newest licence (valid, grace, expired, locked); optional so an older API reads as unknown. */
  licenceState: z.enum(['valid', 'grace', 'expired', 'locked']).nullable().optional(),
  licenceCause: z.string().nullable().optional(),
  latestGraceUntil: z.string().nullable().optional(),
  latestIssuedAt: z.string().nullable().optional(),
  /** The server's silent verdict (D1); optional so an older API reads as not silent. */
  silent: z.boolean().optional(),
});
export type InstallationListItem = z.infer<typeof installationListItemSchema>;
export const installationPageSchema = pageSchema(installationListItemSchema);

/** A product as admin-api returns it (create, list item, detail, patch). */
export const productSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  key: z.string(),
  name: z.string(),
  status: z.string(),
  defaultExpiryMode: z.string(),
  deliveryKinds: z.array(z.string()),
  leaseDays: z.number(),
  graceDays: z.number(),
});
export type Product = z.infer<typeof productSchema>;
export const productPageSchema = pageSchema(productSchema);

/** A limit is an integer >= 0, or null for "unlimited". */
export const limitValueSchema = z.number().nullable();
export type LimitValue = z.infer<typeof limitValueSchema>;

/** A plan (`/admin/v1/products/:id/plans`). Money is integer minor units. */
export const planSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  productId: z.string(),
  name: z.string(),
  modules: z.array(z.string()),
  limits: z.record(limitValueSchema),
  priceMinor: z.number(),
  currency: z.string(),
  period: z.string(),
  trialDays: z.number(),
  active: z.boolean(),
});
export type Plan = z.infer<typeof planSchema>;
export const planPageSchema = pageSchema(planSchema);

/** `GET /admin/v1/products/:id/catalogue` (docs/admin-api.md). */
export const catalogueModuleSchema = z.object({
  key: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  dependsOn: z.array(z.string()),
  core: z.boolean(),
  // false = granted through the plan only; the API refuses a per-subscription override (module_not_remote_toggle).
  remoteToggle: z.boolean(),
  deprecated: z.boolean(),
});
export type CatalogueModule = z.infer<typeof catalogueModuleSchema>;
export const catalogueLimitTypeSchema = z.object({
  key: z.string(),
  name: z.string(),
  unit: z.string().nullable(),
  deprecated: z.boolean(),
});
export type CatalogueLimitType = z.infer<typeof catalogueLimitTypeSchema>;
export const catalogueSchema = z.object({
  modules: z.array(catalogueModuleSchema),
  limitTypes: z.array(catalogueLimitTypeSchema),
  manifests: z.array(z.object({ version: z.string(), publishedAt: z.string() })),
});
export type Catalogue = z.infer<typeof catalogueSchema>;

/** Service token as listed: never carries the secret. */
export const serviceTokenSchema = z.object({
  id: z.string(),
  role: z.string(),
  name: z.string(),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
});
export type ServiceToken = z.infer<typeof serviceTokenSchema>;
export const serviceTokenListSchema = z.object({ items: z.array(serviceTokenSchema) });
/** Response of minting a token: the only place the plaintext `token` ever appears. */
export const createdServiceTokenSchema = serviceTokenSchema.extend({ token: z.string() });
export type CreatedServiceToken = z.infer<typeof createdServiceTokenSchema>;

/** A subscription as create/PATCH return it (docs/admin-api.md). Limit overrides: integer, or null for "unlimited". */
export const subscriptionSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  clientId: z.string(),
  productId: z.string(),
  planId: z.string(),
  extraModules: z.array(z.string()),
  removedModules: z.array(z.string()),
  limitOverrides: z.record(limitValueSchema),
  status: z.string(),
  currentPeriodStart: z.string(),
  currentPeriodEnd: z.string(),
  cancelAt: z.string().nullable(),
});
export type Subscription = z.infer<typeof subscriptionSchema>;

/** `GET /admin/v1/subscriptions/:id`: the stored view plus what licence issuing grants today. */
export const subscriptionDetailSchema = subscriptionSchema.extend({
  effective: z.object({
    modules: z.array(z.string()),
    limits: z.record(limitValueSchema),
    grantDrifted: z.boolean(),
  }),
});
export type SubscriptionDetail = z.infer<typeof subscriptionDetailSchema>;

/** `POST /admin/v1/subscriptions/preview`: always 200; a change that would be refused is `ok: false` with the code the real write returns. */
export const rightsPreviewSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    modules: z.array(z.string()),
    limits: z.record(limitValueSchema),
    added: z.array(z.string()),
    removed: z.array(z.string()),
    limitsChanged: z.array(z.string()),
    affectedInstallations: z.number(),
    grantDrifted: z.boolean(),
  }),
  z.object({ ok: z.literal(false), code: z.string(), detail: z.string() }),
]);
export type RightsPreviewResult = z.infer<typeof rightsPreviewSchema>;

/** One licence in `GET /admin/v1/installations/:id`. The API types status/modules loosely (stored payload), so they stay `unknown`. */
export const licenseSummarySchema = z.object({
  revision: z.number(),
  issuedAt: z.string(),
  validUntil: z.string(),
  keyId: z.string(),
  /** Hourly re-signs of this revision (same rights, new issued_at); absent from older API builds. */
  resigned: z.number().optional(),
  lastSignedAt: z.string().optional(),
  subscriptionStatus: z.unknown(),
  modules: z.unknown(),
});
export type LicenseSummary = z.infer<typeof licenseSummarySchema>;

/** `GET /admin/v1/installations/:id`: the list item plus licences and whether an unused activation code exists. */
export const installationDetailSchema = installationListItemSchema.extend({
  publicKey: z.string().nullable(),
  activationCodeActive: z.boolean(),
  licenses: z.array(licenseSummarySchema),
});
export type InstallationDetail = z.infer<typeof installationDetailSchema>;

/** Response of creating an installation: the only place the plaintext `activationCode` ever appears. */
export const createdInstallationSchema = z.object({
  id: z.string(),
  subscriptionId: z.string(),
  kind: z.string(),
  name: z.string(),
  status: z.string(),
  createdAt: z.string(),
  activationCode: z.string(),
  activationCodeExpiresAt: z.string(),
});
export type CreatedInstallation = z.infer<typeof createdInstallationSchema>;

/** `GET /admin/v1/keys`: public signing keys only, newest first. Dates are null while a key is still the active one. */
export const signingKeySchema = z.object({
  keyId: z.string(),
  status: z.string(),
  activeFrom: z.string(),
  activeUntil: z.string().nullable(),
  retireAfter: z.string().nullable(),
  publicKey: z.string(),
});
export type SigningKey = z.infer<typeof signingKeySchema>;
export const keyListSchema = z.object({
  keys: z.array(signingKeySchema),
  latestKeySetIssuedAt: z.string().nullable(),
});

/** `POST /admin/v1/keys/rotate`. */
export const rotatedKeySchema = z.object({ newKeyId: z.string() });

/** `POST /admin/v1/keys/:keyId/revoke`. */
export const revokedKeySchema = z.object({ keyId: z.string(), status: z.string(), alreadyRetired: z.boolean() });

/** `GET /admin/v1/operators` item. Never carries a password hash or TOTP secret. */
export const operatorSchema = z.object({
  id: z.string(),
  email: z.string(),
  displayName: z.string(),
  status: z.string(),
  roles: z.array(z.string()),
  createdAt: z.string(),
  lastLoginAt: z.string().nullable(),
});
export type Operator = z.infer<typeof operatorSchema>;
export const operatorPageSchema = pageSchema(operatorSchema);

/** Response of creating an operator: the only place the otpauth address (it embeds the TOTP secret) ever appears. */
export const createdOperatorSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  status: z.string(),
  roles: z.array(z.string()),
  otpauthUri: z.string(),
});
export type CreatedOperator = z.infer<typeof createdOperatorSchema>;

/** `GET /admin/v1/outbox` item. `payload` is ids only and is displayed as stored. */
export const outboxEventSchema = z.object({
  seq: z.number(),
  kind: z.string(),
  payload: z.unknown(),
  attempts: z.number(),
  lastError: z.string().nullable(),
  lastAttemptAt: z.string().nullable(),
  createdAt: z.string(),
});
export type OutboxEvent = z.infer<typeof outboxEventSchema>;
export const outboxPageSchema = pageSchema(outboxEventSchema);

/** Response of `POST /admin/v1/alerts/test`; `sent:false` is a 200 (noop provider or failed delivery). */
export const alertTestResultSchema = z.object({ sent: z.boolean(), provider: z.string(), message: z.string() });

/** Response of issuing an owner invite: the only place the plaintext `code` ever appears. */
export const ownerInviteIssuedSchema = z.object({
  code: z.string(),
  expiresAt: z.string(),
});
export type OwnerInviteIssued = z.infer<typeof ownerInviteIssuedSchema>;

// ---------------------------------------------------------------- phase 3
// Mirrors the "Wire contract" of the phase 3 plan. Timestamps are ISO strings.

const jsonObjectSchema = z.record(z.unknown());

/** `GET /admin/v1/fleet` item and `GET /admin/v1/fleet/:installationId`. `warnings` holds silent, stale_backup, old_version, lease_expiring. */
export const fleetItemSchema = z.object({
  installationId: z.string(),
  name: z.string(),
  clientId: z.string(),
  clientName: z.string(),
  productId: z.string(),
  productKey: z.string(),
  kind: z.string(),
  status: z.string(),
  version: z.string().nullable(),
  releaseChannel: z.string(),
  protocolVersion: z.number().nullable(),
  lastHeartbeatAt: z.string().nullable(),
  silentSince: z.string().nullable(),
  lastBackupAt: z.string().nullable(),
  lastUpdateResult: jsonObjectSchema.nullable(),
  latestValidUntil: z.string().nullable(),
  targetVersion: z.string().nullable(),
  warnings: z.array(z.string()),
});
export type FleetItem = z.infer<typeof fleetItemSchema>;
export const fleetPageSchema = pageSchema(fleetItemSchema);

/** `GET /admin/v1/installations/:id/heartbeats` item, newest first; `id` is the sequence cursor. */
export const heartbeatItemSchema = z.object({
  id: z.number(),
  receivedAt: z.string(),
  version: z.string(),
  protocolVersion: z.number().nullable(),
  uptimeSec: z.number().nullable(),
  services: jsonObjectSchema.nullable(),
  lastBackupAt: z.string().nullable(),
  errorCount: z.number().nullable(),
  updateResult: jsonObjectSchema.nullable(),
  metrics: jsonObjectSchema,
  metricsDropped: z.number(),
});
export type HeartbeatItem = z.infer<typeof heartbeatItemSchema>;
export const heartbeatPageSchema = pageSchema(heartbeatItemSchema);

/** `GET /admin/v1/installations/:id/heartbeats/daily?days=30|90|730`; oldest first, missing days omitted. */
export const heartbeatDailySchema = z.object({
  days: z.number(),
  points: z.array(
    z.object({
      day: z.string(),
      beats: z.number(),
      uptimeShare: z.number(),
      errorCount: z.number(),
      lastVersion: z.string(),
      lastBackupAt: z.string().nullable(),
    })
  ),
});
export type HeartbeatDaily = z.infer<typeof heartbeatDailySchema>;

/** `GET /admin/v1/silent-events` item. `notifyError` is the honest Noop failure until phase 4. */
export const silentEventSchema = z.object({
  id: z.string(),
  installationId: z.string(),
  installationName: z.string(),
  clientName: z.string(),
  kind: z.enum(['silent', 'recovered']),
  lastHeartbeatAt: z.string().nullable(),
  notifyError: z.string().nullable(),
  createdAt: z.string(),
});
export type SilentEvent = z.infer<typeof silentEventSchema>;
export const silentEventPageSchema = pageSchema(silentEventSchema);

export const artifactSchema = z.object({ name: z.string(), ref: z.string(), digest: z.string() });
export type Artifact = z.infer<typeof artifactSchema>;

/** `GET /admin/v1/releases` item. */
export const releaseSchema = z.object({
  id: z.string(),
  productId: z.string(),
  productKey: z.string(),
  version: z.string(),
  channel: z.string(),
  artifacts: z.array(artifactSchema),
  protocolMin: z.number(),
  protocolMax: z.number(),
  notes: z.string(),
  publishedAt: z.string(),
});
export type Release = z.infer<typeof releaseSchema>;
export const releasePageSchema = pageSchema(releaseSchema);

/** `GET /admin/v1/release-targets` item: for one installation (`installationId`) or one channel (`channel`), never both. */
export const releaseTargetSchema = z.object({
  id: z.string(),
  productId: z.string(),
  productKey: z.string(),
  installationId: z.string().nullable(),
  installationName: z.string().nullable(),
  channel: z.string().nullable(),
  releaseId: z.string(),
  version: z.string(),
  windowStart: z.string().nullable(),
  windowEnd: z.string().nullable(),
  windowTz: z.string(),
  updatedAt: z.string(),
});
export type ReleaseTarget = z.infer<typeof releaseTargetSchema>;
export const releaseTargetListSchema = z.object({ items: z.array(releaseTargetSchema) });

/** `POST /admin/v1/release-targets`. `protocolUnknown` counts installations that never reported a protocol version. */
export const setTargetResultSchema = z.object({
  target: releaseTargetSchema,
  protocolUnknown: z.number(),
});
export type SetTargetResult = z.infer<typeof setTargetResultSchema>;

/** `PATCH /admin/v1/installations/:id/channel`. */
export const channelResultSchema = z.object({ id: z.string(), releaseChannel: z.string() });
export type ChannelResult = z.infer<typeof channelResultSchema>;

/** `GET /admin/v1/crash-reports` item. */
export const crashReportItemSchema = z.object({
  id: z.string(),
  installationId: z.string(),
  installationName: z.string(),
  clientName: z.string(),
  product: z.string(),
  version: z.string(),
  occurredAt: z.string(),
  receivedAt: z.string(),
  message: z.string(),
});
export type CrashReportItem = z.infer<typeof crashReportItemSchema>;
export const crashReportPageSchema = pageSchema(crashReportItemSchema);

/** `GET /admin/v1/crash-reports/:id`: the list item plus the stack and the free-form context. */
export const crashReportDetailSchema = crashReportItemSchema.extend({
  stack: z.string().nullable(),
  context: jsonObjectSchema,
});
export type CrashReportDetail = z.infer<typeof crashReportDetailSchema>;

// ---- Phase 4 billing (docs/admin-api.md). Money is integer minor units, dates YYYY-MM-DD, timestamps ISO strings. ----

const currencySchema = z.enum(['RSD', 'EUR']);
const deliveryStatusSchema = z.enum(['not_applicable', 'pending', 'sending', 'sent', 'failed']);

export const invoiceListItemSchema = z.object({
  id: z.string(),
  number: z.string(),
  reference: z.string(),
  clientId: z.string(),
  clientName: z.string(),
  subscriptionId: z.string(),
  productKey: z.string(),
  periodStart: z.string(),
  periodEnd: z.string(),
  issueDate: z.string(),
  dueDate: z.string(),
  currency: currencySchema,
  netMinor: z.number(),
  vatMinor: z.number(),
  totalMinor: z.number(),
  paidMinor: z.number(),
  creditedMinor: z.number().default(0),
  status: z.enum(['issued', 'paid', 'void', 'credited']),
  overdue: z.boolean(),
  sefStatus: deliveryStatusSchema,
  sefError: z.string().nullable(),
  pdfStatus: z.enum(['pending', 'sending', 'ready', 'failed']),
  emailStatus: deliveryStatusSchema,
  createdAt: z.string(),
});
export type InvoiceListItem = z.infer<typeof invoiceListItemSchema>;
export const invoicePageSchema = pageSchema(invoiceListItemSchema);

export const creditNoteSchema = z.object({
  id: z.string(),
  number: z.string(),
  invoiceId: z.string(),
  invoiceNumber: z.string(),
  clientId: z.string(),
  amountMinor: z.number(),
  // The gross amount split into tax base and VAT at the invoice's rate (migration 0018).
  netMinor: z.number(),
  vatMinor: z.number(),
  vatRateBp: z.number(),
  currency: z.literal('RSD'),
  reason: z.string(),
  sefStatus: deliveryStatusSchema,
  sefId: z.string().nullable(),
  sefError: z.string().nullable(),
  createdBy: z.string(),
  createdAt: z.string(),
});
export type CreditNote = z.infer<typeof creditNoteSchema>;

export const invoiceDetailSchema = invoiceListItemSchema.extend({
  vatRateBp: z.number(),
  vatNote: z.string().nullable(),
  buyer: z.record(z.unknown()),
  seller: z.record(z.unknown()),
  sefId: z.string().nullable(),
  pdfError: z.string().nullable(),
  emailError: z.string().nullable(),
  voidedAt: z.string().nullable(),
  voidReason: z.string().nullable(),
  paidAt: z.string().nullable(),
  lines: z.array(
    z.object({ position: z.number(), description: z.string(), quantity: z.number(), unitPriceMinor: z.number(), netMinor: z.number() })
  ),
  allocations: z.array(z.object({ paymentId: z.string(), amountMinor: z.number(), receivedOn: z.string(), paymentStatus: z.string() })),
  notices: z.array(z.object({ kind: z.string(), day: z.string(), error: z.string().nullable(), createdAt: z.string() })),
  creditNotes: z.array(creditNoteSchema).default([]),
});
export type InvoiceDetail = z.infer<typeof invoiceDetailSchema>;

export const paymentSchema = z.object({
  id: z.string(),
  clientId: z.string(),
  clientName: z.string(),
  amountMinor: z.number(),
  allocatedMinor: z.number(),
  // For cash paid in EUR the currency is still RSD: amountMinor is the derived RSD amount, these two are its record.
  currency: currencySchema,
  eurMinor: z.number().nullable().optional(),
  nbsRate: z.string().nullable().optional(),
  receivedOn: z.string(),
  source: z.enum(['manual', 'bank_import']),
  bankLineId: z.string().nullable(),
  reference: z.string(),
  note: z.string(),
  status: z.enum(['posted', 'reversed']),
  reversedAt: z.string().nullable(),
  reverseReason: z.string().nullable(),
  allocations: z.array(z.object({ invoiceId: z.string(), invoiceNumber: z.string(), amountMinor: z.number() })),
  createdAt: z.string(),
  // Only on the response of POST payments and POST bank line post (B28).
  periodElapsed: z.boolean().optional(),
});
export type Payment = z.infer<typeof paymentSchema>;
export const paymentPageSchema = pageSchema(paymentSchema);

export const bankImportSchema = z.object({
  id: z.string(),
  filename: z.string(),
  createdAt: z.string(),
  lineCount: z.number(),
  creditCount: z.number(),
  skippedDebits: z.number(),
  duplicates: z.number(),
  posted: z.number(),
  suggested: z.number(),
  unmatched: z.number(),
  ignored: z.number(),
});
export type BankImport = z.infer<typeof bankImportSchema>;
export const bankImportPageSchema = pageSchema(bankImportSchema);

export const bankLineSchema = z.object({
  id: z.string(),
  lineNo: z.number(),
  bookedOn: z.string(),
  amountMinor: z.number(),
  currency: currencySchema,
  payerName: z.string(),
  payerAccount: z.string(),
  reference: z.string(),
  purpose: z.string(),
  bankTxId: z.string().nullable(),
  status: z.enum(['unmatched', 'suggested', 'posted', 'ignored', 'duplicate']),
  suggestedInvoice: z
    .object({ id: z.string(), number: z.string(), clientId: z.string(), clientName: z.string(), openMinor: z.number() })
    .nullable(),
  matchExact: z.boolean(),
  paymentId: z.string().nullable(),
});
export type BankLine = z.infer<typeof bankLineSchema>;
export const bankLinePageSchema = pageSchema(bankLineSchema);

/** Body of `POST invoices/:id/retry-delivery`. `confirmDuplicateRisk` is required by the API for a channel that failed with `outcome_unknown` (SEF may already hold the invoice). */
export const retryDeliveryBodySchema = z.object({
  channel: z.enum(['sef', 'pdf', 'email']),
  confirmDuplicateRisk: z.literal(true).optional(),
});
export type RetryDeliveryBody = z.infer<typeof retryDeliveryBodySchema>;

export const postExactResultSchema = z.object({
  posted: z.number(),
  failed: z.array(z.object({ lineId: z.string(), code: z.string() })),
  /** Line number to pass as `after` for the next batch of 500; null when the import is done. */
  next: z.number().nullable().default(null),
});
export type PostExactResult = z.infer<typeof postExactResultSchema>;

export const billingSummarySchema = z.object({
  currencies: z.array(z.object({ currency: currencySchema, openMinor: z.number(), overdueMinor: z.number(), creditMinor: z.number() })),
  openInvoices: z.number(),
  overdueInvoices: z.number(),
  lastPaymentOn: z.string().nullable(),
});
export type BillingSummary = z.infer<typeof billingSummarySchema>;

/** An automation key for the MCP server. `key` (the secret) comes back once, on creation only. */
export const apiKeyScopeSchema = z.enum(['read', 'write', 'sensitive']);
export const apiKeySchema = z.object({
  id: z.string(),
  name: z.string(),
  keyPrefix: z.string(),
  scope: z.array(apiKeyScopeSchema),
  createdAt: z.string(),
  expiresAt: z.string(),
  revokedAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  status: z.enum(['active', 'expired', 'revoked']),
});
export const apiKeyListSchema = z.object({ items: z.array(apiKeySchema) });
export const createdApiKeySchema = apiKeySchema.extend({ key: z.string() });
export type ApiKeyScope = z.infer<typeof apiKeyScopeSchema>;
export type ApiKey = z.infer<typeof apiKeySchema>;
