import type { z } from 'zod';
import { errorBodySchema } from '@/lib/schemas';
import { onUnauthorized, shouldLogOut } from '@/lib/session-client';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string | undefined,
    message: string
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface ApiOptions<S extends z.ZodTypeAny> {
  body?: unknown;
  /** Fresh TOTP code for actions the API protects with re-confirmation. */
  totp?: string;
  /** Extra request headers (e.g. an Idempotency-Key); a retry after `session_superseded` sends the same ones. */
  headers?: Record<string, string>;
  schema: S;
}

// Exactly the verbs the BFF proxy exports (app/api/admin/[...path]/route.ts);
// a PUT would compile here and then 405 at runtime.
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

/**
 * Typed call to admin-api through the BFF (`/api/admin/<path>`). The session
 * cookie is httpOnly, so nothing here ever handles a token.
 *
 * 401 contract (see session-client.ts):
 * - `session_superseded`: a concurrent refresh replaced the token this request
 *   carried. Retry once; if it still fails the session is really gone.
 * - `session_invalid`: log out via `onUnauthorized()`.
 * - anything else (`totp_required`): just throw, the caller's dialog shows it.
 */
export function api<S extends z.ZodTypeAny>(method: Method, path: string, options: ApiOptions<S>): Promise<z.infer<S>> {
  return apiRequest(method, `/api/admin/${path.replace(/^\/+/, '')}`, options);
}

/** Same client for the BFF's own routes (e.g. `/api/auth/me`), which are not under `/api/admin`. */
export async function apiRequest<S extends z.ZodTypeAny>(
  method: Method,
  url: string,
  { body, totp, headers: extra, schema }: ApiOptions<S>
): Promise<z.infer<S>> {
  const headers: Record<string, string> = { ...extra, 'X-Admin-Web': '1' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (totp) headers['X-TOTP'] = totp;
  const init: RequestInit = {
    method,
    headers,
    credentials: 'same-origin',
    body: body === undefined ? undefined : JSON.stringify(body),
  };

  let res = await fetch(url, init);
  let error = res.ok ? null : await readError(res);

  if (error?.status === 401 && error.code === 'session_superseded') {
    res = await fetch(url, init);
    error = res.ok ? null : await readError(res);
    // Superseded twice in a row cannot be a race any more: treat the session as gone.
    if (error?.status === 401 && error.code === 'session_superseded') {
      onUnauthorized();
      throw error;
    }
  }

  if (error) {
    if (error.status === 401 && shouldLogOut(error.code)) onUnauthorized();
    throw error;
  }

  const text = res.status === 204 ? '' : await res.text();
  // Parsing is deliberate: a response that drifts from the contract must fail loudly here, not deep in a component.
  return schema.parse(text === '' ? undefined : JSON.parse(text));
}

async function readError(res: Response): Promise<ApiError> {
  let code: string | undefined;
  let message: string | undefined;
  try {
    const parsed = errorBodySchema.safeParse(await res.json());
    if (parsed.success) ({ code, message } = parsed.data);
  } catch {
    // Not JSON (e.g. a proxy error page): fall through to the generic text.
  }
  return new ApiError(res.status, code, message ?? `Zahtev nije uspeo (${res.status}).`);
}
