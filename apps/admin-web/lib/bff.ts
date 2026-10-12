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

/**
 * Companion cookie carrying the idle deadline (ISO `expiresAt`). The session
 * token is httpOnly and the API's `auth/me` body has no deadline, so the BFF
 * keeps it here (same attributes and Max-Age as the session cookie) and adds
 * it to `/api/auth/me`; the browser uses it to schedule the proactive refresh.
 */
export const EXPIRY_COOKIE = 'ap_session_exp';

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      const value = part.slice(eq + 1).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

export function readSessionToken(request: Request): string | null {
  return readCookie(request, SESSION_COOKIE);
}

/** The stored idle deadline, or null when the cookie is missing or not a date. */
export function readSessionExpiry(request: Request): string | null {
  const value = readCookie(request, EXPIRY_COOKIE);
  return value && !Number.isNaN(Date.parse(value)) ? value : null;
}

/**
 * STAGING ONLY: `ADMIN_WEB_INSECURE_COOKIES=1` drops `Secure` in production.
 * The NAS staging is served over plain HTTP on a LAN address
 * (http://192.168.1.199:3100), where a browser silently discards a Secure
 * cookie, so nobody could stay logged in. Only the exact value "1" counts.
 * Never set it where the app is reachable over HTTPS or from outside a
 * trusted network: without Secure the session cookie travels in clear text.
 */
function secureCookies(): boolean {
  return process.env.NODE_ENV === 'production' && process.env.ADMIN_WEB_INSECURE_COOKIES !== '1';
}

/**
 * SameSite=Strict, deliberately, not Lax. The cost: a top-level navigation
 * from another site (a link in an e-mail, a chat message, a bookmark manager
 * that opens via a redirect) arrives WITHOUT the cookie, so an operator who is
 * signed in lands on /login once and has to click through it. The benefit:
 * no cross-site request of any kind, including a top-level GET, ever carries
 * the session, which leaves the CSRF check below as a second layer rather than
 * the only one. For an admin console that can revoke installations and rotate
 * keys, one extra click on inbound links is the cheaper side of that trade.
 */
function cookieAttributes(maxAge: number): string {
  const secure = secureCookies() ? '; Secure' : '';
  return `; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Strict${secure}`;
}

/** Max-Age is the time left to the API's absolute deadline, so the cookie never outlives the session. */
export function sessionSetCookies(session: ApiSession, now: number = Date.now()): string[] {
  const seconds = Math.max(0, Math.floor((Date.parse(session.absoluteExpiresAt) - now) / 1000));
  const attrs = cookieAttributes(seconds);
  return [`${SESSION_COOKIE}=${session.token}${attrs}`, `${EXPIRY_COOKIE}=${session.expiresAt}${attrs}`];
}

/** Both cookies always go together: a stale deadline without a session would mislead the client. */
export function clearSessionCookies(): string[] {
  return [`${SESSION_COOKIE}=${cookieAttributes(0)}`, `${EXPIRY_COOKIE}=${cookieAttributes(0)}`];
}

/** JSON response that also sets/clears the session cookies (one Set-Cookie header each). */
export function withCookies(res: Response, cookies: string[]): Response {
  for (const c of cookies) res.headers.append('Set-Cookie', c);
  return res;
}

/**
 * CSRF guard for mutating methods. SameSite=Strict already blocks cross-site
 * cookie sending; this is the second layer: a custom header (cannot be set by
 * a plain cross-origin form) plus an Origin equal to our own. A missing Origin
 * is refused too: browsers always send it on same-origin POST/PATCH/DELETE.
 * Returns a 403 response to send, or null when the request may proceed.
 *
 * "Our own" host is the request's Host header, not `request.url`: behind the
 * custom server (`server.js`) Next builds `request.url` from its own default
 * (`localhost:3000`), whatever address the browser used, so comparing against
 * it refused every same-origin POST (found by the E2E suite). A cross-site
 * page cannot choose the Host its victim's browser sends, so Origin host ==
 * Host is the standard same-origin test. The scheme is not compared: TLS may
 * be terminated in front of the app, and a scheme alone does not make a
 * request cross-site. `request.url` remains the fallback when Host is absent.
 *
 * DNS rebinding is the one case where an attacker does choose Host: their
 * page's name re-resolves to this server, so Origin and Host match (both the
 * attacker's name) and this check passes. That gap is safe because cookies are
 * scoped to the host the browser thinks it is talking to: the request carries
 * no `ap_session` set for our host, so it reaches the API without a session
 * and gets 401 (login itself still needs the password and a TOTP code).
 */
export function rejectCsrf(request: Request): Response | null {
  if (!MUTATING.has(request.method.toUpperCase())) return null;
  const ownHost = request.headers.get('host') ?? new URL(request.url).host;
  if (request.headers.get('x-admin-web') !== '1' || originHost(request.headers.get('origin')) !== ownHost) {
    return jsonResponse(403, { code: 'csrf_rejected', message: 'Zahtev je odbijen.' });
  }
  return null;
}

/** Host (with port) of an Origin header; null for a missing, opaque ("null") or malformed one. */
function originHost(origin: string | null): string | null {
  if (!origin) return null;
  try {
    const url = new URL(origin);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.host : null;
  } catch {
    return null;
  }
}

/**
 * Address the API should treat as the operator. Next 15 route handlers have no
 * `request.ip`; Next's own server only fills `x-forwarded-for` from the socket
 * when the header is absent (`??=`), so a browser-sent value would survive.
 * `server.js` therefore deletes the browser's `x-forwarded-for` and
 * `x-real-ip` before Next sees the request, so the single `x-forwarded-for`
 * value read here is `socket.remoteAddress`. There is deliberately no
 * `x-real-ip` fallback (a browser can set it). The app must be started through
 * `server.js`. If a reverse proxy is ever added, trusting N hops must be
 * explicit configuration, not a default.
 */
export function clientAddress(request: Request): string | null {
  return request.headers.get('x-forwarded-for')?.trim() || null;
}

/** RFC 6265 cookie-octet: no controls, space, quote, comma, semicolon, backslash or non-ASCII. */
const COOKIE_SAFE = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+$/;

export interface ApiSession {
  token: string;
  expiresAt: string;
  absoluteExpiresAt: string;
}

/**
 * Validates a 200 login/refresh body. Returns null when it is not usable (no
 * string token, a token that could inject cookie attributes, or unparseable
 * deadlines); callers answer an honest 502 rather than set `ap_session=undefined`.
 */
export async function readApiSession(res: Response): Promise<ApiSession | null> {
  try {
    const b = (await res.json()) as Partial<ApiSession>;
    if (typeof b.token !== 'string' || !COOKIE_SAFE.test(b.token)) return null;
    if (typeof b.expiresAt !== 'string' || typeof b.absoluteExpiresAt !== 'string') return null;
    if (Number.isNaN(Date.parse(b.absoluteExpiresAt)) || Number.isNaN(Date.parse(b.expiresAt))) return null;
    // Both values end up in cookies: refuse anything that is not a plain cookie-safe string.
    if (!COOKIE_SAFE.test(b.expiresAt)) return null;
    return { token: b.token, expiresAt: b.expiresAt, absoluteExpiresAt: b.absoluteExpiresAt };
  } catch {
    return null;
  }
}

export function badApiResponse(): Response {
  return jsonResponse(502, { code: 'api_invalid_response', message: 'Servis je vratio neispravan odgovor.' });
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

/**
 * Records `token` as replaced. Returns whether it was NOT already recorded, so
 * a tentative mark (set before the refresh call, see the refresh route) can be
 * undone without erasing a mark an earlier, successful refresh made.
 */
export function markSuperseded(token: string, now: number = Date.now()): boolean {
  const fresh = !isSuperseded(token, now);
  superseded.delete(digest(token)); // re-insert keeps Map order = age order
  superseded.set(digest(token), now + SUPERSEDED_TTL_MS);
  pruneSuperseded(now);
  return fresh;
}

export function unmarkSuperseded(token: string): void {
  superseded.delete(digest(token));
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

/**
 * Relays an API 401.
 * - Only `session_invalid` is a session failure. Any other 401 code (notably
 *   `totp_required` for a mistyped fresh-TOTP code) is passed through and the
 *   cookie is kept, otherwise a typo would log the operator out.
 * - `session_invalid` for a token a refresh already replaced is relayed as
 *   `session_superseded` with the cookie untouched: the browser holds the new
 *   token, so the client should retry once instead of logging out.
 * - Otherwise the cookie is cleared.
 */
export async function unauthorizedResponse(res: Response, usedToken: string | null): Promise<Response> {
  const out = await relayError(res);
  const body = (await out.clone().json()) as { code: string };
  if (body.code !== 'session_invalid') return out;
  if (usedToken && isSuperseded(usedToken)) {
    return jsonResponse(401, {
      code: 'session_superseded',
      message: 'Sesija je obnovljena. Pokušajte ponovo.',
    });
  }
  return withCookies(out, clearSessionCookies());
}
