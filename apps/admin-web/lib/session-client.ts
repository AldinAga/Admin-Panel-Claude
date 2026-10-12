/**
 * Browser-side session helpers. The token never reaches this code: it lives
 * in an httpOnly cookie, and everything here goes through the BFF.
 */

const REFRESH_THRESHOLD_MS = 30 * 60 * 1000;

let navigate: (url: string) => void = (url) => window.location.assign(url);
let redirected = false;
let inFlight: Promise<SessionTimes | null> | null = null;

export interface SessionTimes {
  expiresAt: string;
  absoluteExpiresAt: string;
}

/**
 * Called by the API client on any 401. Sends the operator to the login page
 * exactly once per page lifetime: parallel requests that all fail with 401
 * must not each trigger a navigation (that is the request loop to avoid).
 */
export function onUnauthorized(): void {
  if (redirected) return;
  redirected = true;
  const next = encodeURIComponent(window.location.pathname + window.location.search);
  navigate(`/login?next=${next}`);
}

/**
 * When the idle deadline is under 30 minutes away, renew the session once.
 * Concurrent triggers share one in-flight promise: the API invalidates the old
 * token on refresh, so two parallel refreshes would make the second one 401.
 * Resolves with the new deadlines, or null when no refresh was needed/possible.
 */
export function scheduleRefresh(expiresAt: string): Promise<SessionTimes | null> {
  if (inFlight) return inFlight;
  if (Date.parse(expiresAt) - Date.now() >= REFRESH_THRESHOLD_MS) return Promise.resolve(null);
  inFlight = doRefresh().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/**
 * What a 401 from the BFF means (contract for Task 3's `api()`):
 * - `session_invalid`: the session is gone, call `onUnauthorized()`.
 * - `session_superseded`: the token this request used was replaced by a
 *   refresh; the browser already holds the new cookie, so retry the request
 *   ONCE and only then, if it fails again, treat it as `session_invalid`.
 * - anything else (e.g. `totp_required`): not a session failure, show the error.
 */
export function shouldLogOut(code: string | undefined): boolean {
  return code === 'session_invalid';
}

async function doRefresh(): Promise<SessionTimes | null> {
  try {
    const res = await fetch('/api/auth/refresh', { method: 'POST', headers: { 'X-Admin-Web': '1' } });
    if (res.status === 401) {
      const body = (await res.json().catch(() => ({}))) as { code?: string };
      if (shouldLogOut(body.code)) onUnauthorized();
      return null;
    }
    if (!res.ok) return null;
    return (await res.json()) as SessionTimes;
  } catch {
    return null;
  }
}

/** Test seams: replace the navigation function and reset module state. */
export function setNavigatorForTests(fn: (url: string) => void): void {
  navigate = fn;
  redirected = false;
  inFlight = null;
}
