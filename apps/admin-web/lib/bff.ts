import { createHash } from 'node:crypto';

/**
 * Server-side helpers for the BFF. The session token lives only in the
 * httpOnly `ap_session` cookie; nothing in this file ever returns it to the
 * browser in a response body.
 */

export const SESSION_COOKIE = 'ap_session';
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function apiBase(): string {
  return (process.env.ADMIN_API_URL ?? 'http://localhost:4100').replace(/\/+$/, '');
}

export function jsonResponse(status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extraHeaders },
  });
}

export function readSessionToken(request: Request): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === SESSION_COOKIE) {
      const value = part.slice(eq + 1).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

function cookieAttributes(maxAge: number): string {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Strict${secure}`;
}

/** Max-Age is the time left to the API's absolute deadline, so the cookie never outlives the session. */
export function sessionSetCookie(token: string, absoluteExpiresAt: string, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.floor((Date.parse(absoluteExpiresAt) - now) / 1000));
  return `${SESSION_COOKIE}=${token}${cookieAttributes(seconds)}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=${cookieAttributes(0)}`;
}

/**
 * CSRF guard for mutating methods. SameSite=Strict already blocks cross-site
 * cookie sending; this is the second layer: a custom header (cannot be set by
 * a plain cross-origin form) plus an Origin equal to our own. A missing Origin
 * is refused too: browsers always send it on same-origin POST/PATCH/DELETE.
 * Returns a 403 response to send, or null when the request may proceed.
 */
export function rejectCsrf(request: Request): Response | null {
  if (!MUTATING.has(request.method.toUpperCase())) return null;
  const origin = request.headers.get('origin');
  const ownOrigin = new URL(request.url).origin;
  if (request.headers.get('x-admin-web') !== '1' || origin !== ownOrigin) {
    return jsonResponse(403, { code: 'csrf_rejected', message: 'Zahtev je odbijen.' });
  }
  return null;
}

/**
 * Address the API should treat as the operator. Next 15 route handlers have no
 * `request.ip`; Next's own server only fills `x-forwarded-for` from the socket
 * when the header is absent (`??=`), so a browser-sent value would survive.
 * We therefore take the RIGHTMOST entry, which is the one appended by the
 * nearest hop (the reverse proxy in front of the BFF) and cannot be forged by
 * the browser, and we never forward the browser's chain. Falls back to
 * `x-real-ip`. Deploy the BFF behind a proxy that appends the peer address;
 * exposed directly, the header cannot be trusted and the rate limiter at the
 * API would see whatever the client claims.
 */
export function clientAddress(request: Request): string | null {
  const xff = request.headers.get('x-forwarded-for');
  if (xff) {
    const parts = xff.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1]!;
  }
  return request.headers.get('x-real-ip')?.trim() || null;
}

/* ---- Superseded-token memory ------------------------------------------
 * Race: request A leaves with token T1, `/api/auth/refresh` swaps the cookie
 * to T2 (the API kills T1 at once), A returns 401. Clearing the cookie then
 * would wipe T2 and log the operator out for nothing. So refresh records the
 * old token here (as a SHA-256 hash, never the token) and the proxy skips the
 * clearing when the token it forwarded is a superseded one.
 *
 * ASSUMES A SINGLE BFF PROCESS: the store is module memory. A multi-instance
 * deployment would need a shared store (e.g. Redis with the same TTL) or
 * sticky routing. Entries live 5 minutes, which comfortably exceeds any
 * in-flight request; the size is capped, evicting the oldest first.
 */
const SUPERSEDED_TTL_MS = 5 * 60 * 1000;
const SUPERSEDED_MAX = 1000;
const superseded = new Map<string, number>();

const digest = (token: string) => createHash('sha256').update(token).digest('hex');

function pruneSuperseded(now: number): void {
  for (const [key, expires] of superseded) if (expires <= now) superseded.delete(key);
  while (superseded.size > SUPERSEDED_MAX) {
    const oldest = superseded.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    superseded.delete(oldest);
  }
}

export function markSuperseded(token: string, now: number = Date.now()): void {
  superseded.delete(digest(token)); // re-insert keeps Map order = age order
  superseded.set(digest(token), now + SUPERSEDED_TTL_MS);
  pruneSuperseded(now);
}

export function isSuperseded(token: string, now: number = Date.now()): boolean {
  const expires = superseded.get(digest(token));
  return expires !== undefined && expires > now;
}

export function resetSupersededForTests(): void {
  superseded.clear();
}

/** Calls the API; a network failure becomes an honest 502 instead of a thrown error. */
export async function callApi(path: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(`${apiBase()}${path}`, { cache: 'no-store', redirect: 'manual', ...init });
  } catch {
    return jsonResponse(502, { code: 'api_unreachable', message: 'Servis nije dostupan. Pokušajte ponovo.' });
  }
}

/** Relays an API error as `{ code, message }` with the same status, tolerating non-JSON bodies. */
export async function relayError(res: Response): Promise<Response> {
  let code = 'upstream_error';
  let message = 'Došlo je do greške.';
  try {
    const body = (await res.json()) as { code?: unknown; message?: unknown };
    if (typeof body.code === 'string') code = body.code;
    if (typeof body.message === 'string') message = body.message;
  } catch {
    /* keep the generic error */
  }
  return jsonResponse(res.status, { code, message });
}

/** Headers for an authenticated API call; the browser's own Authorization is never consulted. */
export function apiHeaders(request: Request, token: string | null, extra: Record<string, string> = {}): Headers {
  const h = new Headers(extra);
  if (token) h.set('Authorization', `Bearer ${token}`);
  const ip = clientAddress(request);
  if (ip) h.set('X-Forwarded-For', ip);
  return h;
}

/** A 401 response that clears the cookie unless the token used was already replaced by a refresh. */
export function unauthorizedResponse(res: Response, usedToken: string | null): Promise<Response> {
  return relayError(res).then((out) => {
    if (!usedToken || !isSuperseded(usedToken)) out.headers.append('Set-Cookie', clearSessionCookie());
    return out;
  });
}
