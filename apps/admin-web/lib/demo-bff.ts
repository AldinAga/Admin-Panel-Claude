import 'server-only';
import { z } from 'zod';
import { apiHeaders, callApi, jsonResponse, readSessionToken, rejectCsrf, relayError, unauthorizedResponse } from '@/lib/bff';

/**
 * Server-side half of "Demo restorani": the BFF routes under /api/demo call the POS cloud-api over its INTERNAL URL
 * with a shared job token. Nothing here is imported by client code.
 *
 * Rules this file keeps:
 * - the token and the upstream URL never appear in a response body, a header or a log line (there is no console
 *   call in this file on purpose);
 * - only an operator holding the `owner` role gets through, judged by admin-api's own `auth/me`;
 * - `x-operator` is derived here from that session, never from the browser request;
 * - a successful upstream answer is rebuilt from an allow-list of fields (the schemas below), and an upstream 404/409
 *   text is never relayed: the browser gets one fixed Serbian message per status;
 * - reset sends no Idempotency-Key: cloud-api's reset() reads none and has no replay (only create does), so the UI
 *   protects it with the disabled button and the in-flight guard in the page.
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
  notFound: 'Demo restoran više ne postoji.',
  conflict: 'Radnja nije dozvoljena za ovaj restoran.',
  badRequest: 'Zahtev nije ispravan.',
  keyRequired: 'Nedostaje ključ zahteva.',
} as const;

// Allow-lists: zod objects drop every key that is not named, so an extra upstream field never reaches the browser.
const tenantOut = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  locationId: z.string().optional(),
  demoSeededAt: z.string().nullable(),
  demoSeedVersion: z.number().optional(),
  createdAt: z.string(),
});
const credentialsOut = z.object({
  tenantId: z.string(),
  name: z.string(),
  locationId: z.string().optional(),
  ownerEmail: z.string(),
  password: z.string(),
  demoSeededAt: z.string().nullable().optional(),
  employees: z.array(z.object({ code: z.string(), name: z.string(), role: z.string(), pin: z.string() })),
});
const replayOut = z.object({ replayed: z.literal(true), tenant: tenantOut });
const configOut = z.object({
  mail: z.object({ allowed: z.boolean(), misconfigured: z.boolean() }),
  fiscal: z.object({ blocked: z.boolean(), reason: z.string() }),
  limit: z.object({ max: z.number().nullable() }),
});
const listedForDelete = z.array(z.object({ id: z.string(), name: z.string() }));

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
export function mapUpstreamError(res: Response): Response {
  const { status } = res;
  if (status === 401 || status === 403 || status === 503) {
    return jsonResponse(503, { code: 'demo_unavailable', message: msg.unavailable });
  }
  if (status === 404) return jsonResponse(404, { code: 'demo_not_found', message: msg.notFound });
  if (status === 409) return jsonResponse(409, { code: 'demo_conflict', message: msg.conflict });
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

  const base = 'internal/demo-tenants';

  if (route.method === 'DELETE') {
    // The browser's typed name is checked here against the upstream list, so the confirmation does not live only in the UI.
    let typed: unknown;
    try {
      typed = (JSON.parse(await request.text()) as { name?: unknown }).name;
    } catch {
      return jsonResponse(400, { code: 'demo_bad_request', message: msg.badRequest });
    }
    if (typeof typed !== 'string' || !typed.trim() || typed.length > 120) {
      return jsonResponse(400, { code: 'demo_bad_request', message: msg.badRequest });
    }
    const listRes = await callDemo(env, who.operator, { method: 'GET', path: base });
    if (listRes.status === 599) return jsonResponse(502, { code: 'demo_unreachable', message: msg.retry });
    if (!listRes.ok) return mapUpstreamError(listRes);
    const listed = listedForDelete.safeParse(await listRes.json().catch(() => null));
    if (!listed.success) return jsonResponse(502, { code: 'demo_upstream_error', message: msg.retry });
    const target = listed.data.find((t) => t.id.toLowerCase() === idPart.toLowerCase());
    if (!target) return jsonResponse(404, { code: 'demo_not_found', message: msg.notFound });
    if (target.name.trim() !== typed.trim()) return jsonResponse(409, { code: 'demo_conflict', message: msg.conflict });
  }

  const path = route.tail ? `${base}/${route.tail}` : base;
  const res = await callDemo(env, who.operator, { method: route.method, path, body, idempotencyKey });
  if (res.status === 599) return jsonResponse(502, { code: 'demo_unreachable', message: msg.retry });
  if (!res.ok) return mapUpstreamError(res);

  // Delete answers 204, an empty 200 or {deleted:true}: the body does not matter, the status is the answer.
  if (route.method === 'DELETE') {
    await res.text().catch(() => '');
    return jsonResponse(200, { deleted: true });
  }

  const raw: unknown = await res.json().catch(() => null);
  let out: { success: true; data: unknown } | { success: false };
  if (isConfig) out = configOut.safeParse(raw);
  else if (route.method === 'GET') out = z.array(tenantOut).safeParse(raw);
  else if ((raw as { replayed?: unknown } | null)?.replayed === true) out = replayOut.safeParse(raw);
  else out = credentialsOut.safeParse(raw);
  if (!out.success) return jsonResponse(502, { code: 'demo_upstream_error', message: msg.retry });
  // May carry a one-time password and PINs: jsonResponse sends it no-store, and it is never logged.
  return jsonResponse(res.status, out.data);
}
