import { apiHeaders, callApi, jsonResponse, readSessionToken, rejectCsrf, relayError, unauthorizedResponse } from '@/lib/bff';

/**
 * Server-side half of "Demo restorani": the BFF routes under /api/demo call the POS cloud-api over its INTERNAL URL
 * with a shared job token. Nothing here is imported by client code.
 *
 * Rules this file keeps:
 * - the token and the upstream URL never appear in a response body, a header or a log line (there is no console
 *   call in this file on purpose);
 * - only an operator holding the `owner` role gets through, judged by admin-api's own `auth/me`;
 * - `x-operator` is derived here from that session, never from the browser request.
 */

export const OWNER_ROLE = 'owner';
const GET_TIMEOUT_MS = 15_000;
// Create and reset are synchronous on the server and can take a while (seeding a restaurant).
const MUTATION_TIMEOUT_MS = 120_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[\x21-\x7E]{1,200}$/;

const msg = {
  forbidden: 'Nemate dozvolu.',
  notConfigured: 'Demo administracija nije podešena',
  unavailable: 'Demo administracija nije dostupna',
  retry: 'Nije uspelo, probajte ponovo',
  notFound: 'Restoran nije pronađen.',
  badRequest: 'Zahtev nije ispravan.',
  keyRequired: 'Nedostaje ključ zahteva.',
} as const;

export function demoEnv(): { base: string; token: string } | null {
  const base = (process.env.DEMO_API_URL ?? '').trim().replace(/\/+$/, '');
  const token = (process.env.DEMO_ADMIN_TOKEN ?? '').trim();
  return base && token ? { base, token } : null;
}

/** A header-safe label for the audit trail of cloud-api: the operator's e-mail (or id), ASCII only, 100 chars at most. */
export function operatorLabel(me: { id?: unknown; email?: unknown }): string {
  const email = typeof me.email === 'string' ? me.email : '';
  const clean = email.replace(/[^A-Za-z0-9@._+-]/g, '_').slice(0, 100);
  return clean || `operator:${String(me.id ?? 'unknown').replace(/[^A-Za-z0-9-]/g, '_').slice(0, 60)}`;
}

/** Maps a cloud-api failure to what the browser may learn. 401/403/503 stay generic: they would leak configuration detail. */
export async function mapUpstreamError(res: Response): Promise<Response> {
  const { status } = res;
  if (status === 401 || status === 403 || status === 503) {
    return jsonResponse(503, { code: 'demo_unavailable', message: msg.unavailable });
  }
  if (status === 404 || status === 409) {
    let message: string = status === 404 ? msg.notFound : 'Radnja nije moguća za ovaj demo restoran.';
    try {
      const body = (await res.json()) as { message?: unknown };
      if (typeof body.message === 'string' && body.message.trim()) message = body.message.slice(0, 300);
    } catch {
      /* keep the fallback */
    }
    return jsonResponse(status, { code: status === 404 ? 'demo_not_found' : 'demo_conflict', message });
  }
  if (status === 400) return jsonResponse(400, { code: 'demo_bad_request', message: msg.badRequest });
  return jsonResponse(502, { code: 'demo_upstream_error', message: msg.retry });
}

interface DemoCall {
  method: 'GET' | 'POST' | 'DELETE';
  /** Path under internal/demo-tenants (no leading slash), already validated. */
  path: string;
  body?: unknown;
  idempotencyKey?: string;
}

async function callDemo(env: { base: string; token: string }, operator: string, call: DemoCall): Promise<Response> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'x-internal-job-token': env.token,
    'x-operator': operator,
  };
  if (call.idempotencyKey) headers['Idempotency-Key'] = call.idempotencyKey;
  if (call.body !== undefined) headers['Content-Type'] = 'application/json';
  try {
    return await fetch(`${env.base}/${call.path}`, {
      method: call.method,
      headers,
      body: call.body === undefined ? undefined : JSON.stringify(call.body),
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(call.method === 'GET' ? GET_TIMEOUT_MS : MUTATION_TIMEOUT_MS),
    });
  } catch {
    // Network failure, timeout or abort: the error object may carry the URL, so it is dropped here.
    return new Response(null, { status: 599 });
  }
}

/** Resolves the operator behind the session cookie, or the response to send instead (401 / 403 / relayed error). */
async function ownerOrResponse(request: Request): Promise<{ operator: string } | Response> {
  const token = readSessionToken(request);
  if (!token) return jsonResponse(401, { code: 'session_invalid', message: 'Sesija je istekla.' });
  const res = await callApi('/admin/v1/auth/me', { method: 'GET', headers: apiHeaders(request, token) });
  if (res.status === 401) return unauthorizedResponse(res, token);
  if (!res.ok) return relayError(res);
  let me: { id?: unknown; email?: unknown; roles?: unknown };
  try {
    me = await res.json();
  } catch {
    return jsonResponse(502, { code: 'api_invalid_response', message: 'Servis je vratio neispravan odgovor.' });
  }
  if (!Array.isArray(me.roles) || !me.roles.includes(OWNER_ROLE)) {
    return jsonResponse(403, { code: 'forbidden', message: msg.forbidden });
  }
  return { operator: operatorLabel(me) };
}

export interface DemoRoute {
  method: 'GET' | 'POST' | 'DELETE';
  /** Tail after internal/demo-tenants: '', 'config', '<id>' or '<id>/reset'. Anything else with a non-UUID id is a 404. */
  tail: string;
  /** Create only: the browser's Idempotency-Key is required and forwarded. */
  needsKey?: boolean;
}

export async function handleDemo(request: Request, route: DemoRoute): Promise<Response> {
  const blocked = rejectCsrf(request);
  if (blocked) return blocked;

  const idPart = route.tail.split('/')[0] ?? '';
  const isConfig = route.method === 'GET' && route.tail === 'config';
  if (idPart && !isConfig && !UUID.test(idPart)) {
    return jsonResponse(404, { code: 'demo_not_found', message: msg.notFound });
  }

  const who = await ownerOrResponse(request);
  if (who instanceof Response) return who;

  const env = demoEnv();
  if (!env) return jsonResponse(503, { code: 'demo_not_configured', message: msg.notConfigured });

  let body: unknown;
  let idempotencyKey: string | undefined;
  if (route.needsKey) {
    idempotencyKey = request.headers.get('idempotency-key') ?? '';
    if (!KEY.test(idempotencyKey)) return jsonResponse(400, { code: 'idempotency_key_required', message: msg.keyRequired });
    let name: unknown;
    try {
      const text = await request.text();
      name = text ? (JSON.parse(text) as { name?: unknown }).name : undefined;
    } catch {
      return jsonResponse(400, { code: 'demo_bad_request', message: msg.badRequest });
    }
    if (name !== undefined && name !== null && (typeof name !== 'string' || name.length > 120)) {
      return jsonResponse(400, { code: 'demo_bad_request', message: msg.badRequest });
    }
    const trimmed = typeof name === 'string' ? name.trim() : '';
    body = trimmed ? { name: trimmed } : {};
  }

  const path = route.tail ? `internal/demo-tenants/${route.tail}` : 'internal/demo-tenants';
  const res = await callDemo(env, who.operator, { method: route.method, path, body, idempotencyKey });
  if (res.status === 599) return jsonResponse(502, { code: 'demo_unreachable', message: msg.retry });
  if (!res.ok) return mapUpstreamError(res);

  let text: string;
  try {
    text = await res.text();
    JSON.parse(text);
  } catch {
    return jsonResponse(502, { code: 'demo_upstream_error', message: msg.retry });
  }
  // The body may carry a one-time password and PINs: relayed as is, never cached, never logged.
  return new Response(text, { status: res.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}
