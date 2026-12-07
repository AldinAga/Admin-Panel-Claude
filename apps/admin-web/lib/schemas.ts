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
});
export type Dashboard = z.infer<typeof dashboardSchema>;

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

/** Response of issuing an owner invite: the only place the plaintext `code` ever appears. */
export const ownerInviteIssuedSchema = z.object({
  code: z.string(),
  expiresAt: z.string(),
});
export type OwnerInviteIssued = z.infer<typeof ownerInviteIssuedSchema>;
