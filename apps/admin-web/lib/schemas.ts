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
  // Not sent by admin-api today; if the BFF ever adds it, useMe feeds it to scheduleRefresh.
  expiresAt: z.string().optional(),
});
export type Me = z.infer<typeof meSchema>;

/** Every list endpoint returns `{ items, nextCursor }`; `nextCursor` is null on the last page. */
export function pageSchema<T extends z.ZodTypeAny>(item: T) {
  return z.object({ items: z.array(item), nextCursor: z.string().nullable() });
}
export type Page<T> = { items: T[]; nextCursor: string | null };
