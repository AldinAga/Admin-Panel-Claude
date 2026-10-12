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
    silentOver24h: z.number(),
  }),
  outbox: z.object({ pending: z.number(), stuck: z.number() }),
  keys: z.object({ activeKeyId: z.string().nullable(), lastRotationAt: z.string().nullable() }),
});
export type Dashboard = z.infer<typeof dashboardSchema>;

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
