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
