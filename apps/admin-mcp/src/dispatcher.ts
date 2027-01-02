import { z } from 'zod';
import { ConfirmStore, keyHashOf } from './confirm';
import { scrubString, scrubText, scrubValue } from './redact';
import { hotelToolByName } from './hotel-tools';
import { posToolByName } from './pos-tools';
import { PosRegistry, PosUpstream } from './pos-upstreams';
import { Notifier, noticeText, unknownOutcomeText } from './telegram';
import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT, PATH_PARAM_RE, ToolDef, shapeOf, toolByName } from './tools';

// SDK-free core: takes a tool name, arguments and the caller's key, talks to admin-api, and applies the
// confirmation rules. Tests call it directly; server.ts only wires it to the MCP SDK.

export interface ToolResult {
  text: string;
  isError: boolean;
}

export interface CallContext {
  // The caller's key, read from this request's Authorization header. Never stored.
  apiKey: string;
  // Present only when the client reported form elicitation: asks the human and resolves to their answer.
  elicit?: (message: string) => Promise<'accept' | 'decline' | 'cancel'>;
}

export interface DispatcherOptions {
  upstreamUrl: string;
  store: ConfirmStore;
  notifier: Notifier;
  log: (line: string) => void;
  now?: () => number;
  fetchFn?: typeof fetch;
  // The restaurants whose POS this server may act on. Without it the POS tools are not registered.
  pos?: PosRegistry;
  // The hotels this server may act on, with their own automation keys. Without it the hotel tools are not registered.
  hotels?: PosRegistry;
  // Upper bound of one answer, in characters (about 4 per token): well under the 25,000 token client limit.
  maxChars?: number;
  timeoutMs?: number;
}

interface UpstreamResult {
  status: number;
  json: unknown;
  text: string;
  retryAfter: string | null;
}

const MAX_CHARS = 60_000;
// A client id that cannot exist: the target of the scope probe for POS changes (see requireScope).
const NIL_CLIENT = '00000000-0000-4000-8000-000000000000';
const PREVIEW_BEFORE_CHARS = 6000;
const FORBIDDEN_PATH = /\/(api-keys|auth)(\/|$)/i;

const fail = (code: string, message: string, status?: number): ToolResult => ({
  text: JSON.stringify({ error: { ...(status === undefined ? {} : { status }), code, message } }),
  isError: true,
});

// Whatever comes back from an upstream: the caller's key, the restaurant's POS key and its address are replaced
// even if the upstream echoes them (redact.ts then removes anything else that looks like a key).
function cleanseText(text: string, ctx: CallContext, target?: PosUpstream): string {
  let out = text.split(ctx.apiKey).join('[key]');
  if (target) out = out.split(target.key).join('[key]').split(target.url).join('[url]');
  return out;
}

function cleanse(v: unknown, ctx: CallContext, target?: PosUpstream): unknown {
  const text = JSON.stringify(v);
  return text === undefined ? v : JSON.parse(cleanseText(text, ctx, target));
}

// True when the failure happened before any byte of the request could have reached admin-api.
function neverSent(err: unknown): boolean {
  if (err instanceof Error && (err.message === 'bad_path_param' || err.message === 'path_not_allowed')) return true;
  const cause = (err as { cause?: { code?: unknown; message?: unknown; errors?: Array<{ code?: unknown }> } } | null)?.cause;
  // Node 24 fetch refuses blocked ports (such as 1) with a plain Error "bad port" and no code, before connecting.
  if (cause?.message === 'bad port') return true;
  // With several addresses (localhost, IPv4 and IPv6) Node reports an AggregateError: every attempt must be a refusal.
  const codes = cause?.errors?.length ? cause.errors.map((e) => e?.code) : [cause?.code];
  return codes.every((c) => c === 'ECONNREFUSED' || c === 'ENOTFOUND' || c === 'EAI_AGAIN');
}

const POS_PREFIX = '/api/v1';
// The parts of a POS API this server may touch at all (a second line behind the tool table, which only holds
// routes a POS key may change). No payments or discounts (MCP never touches money), no auth, devices, roles, fiscal, sync, keys.
const POS_AREAS = new Set(['catalog', 'inventory', 'areas', 'tables', 'roster', 'modules', 'employees', 'orders', 'locations']);
// Parts of the POS that exist here for GET only (money is read only for MCP; kitchen and licence state are read only for now).
const POS_READ_ONLY_AREAS = new Set(['payments', 'analytics', 'kds', 'guest-requests', 'licence']);

// The hotel API has no prefix. Only the routes of hotel-tools.ts (the ones a hotel lets its key use) may be built:
// no /auth, /mcp-keys, /users, /licence, settings, publish, payments, SEF, devices, links; folio, companies and the like only as the GET reads listed last.
// Each entry binds a path to the methods the tool table uses on it: a path allowed for GET is not allowed for POST/PUT/PATCH/DELETE.
const HOTEL_PATHS: Array<[RegExp, readonly string[]]> = [
  [/^\/unit-types$/, ['GET', 'POST']],
  [/^\/unit-types\/[^/]+$/, ['PATCH']],
  [/^\/units$/, ['GET', 'POST']],
  [/^\/units\/[^/]+$/, ['PATCH']],
  [/^\/units\/[^/]+\/cleanliness$/, ['PUT']],
  [/^\/rate-plans$/, ['GET', 'POST']],
  [/^\/rate-plans\/[^/]+$/, ['PATCH']],
  [/^\/rate-plans\/[^/]+\/days$/, ['GET', 'PUT']],
  [/^\/reservations$/, ['GET', 'POST']],
  [/^\/reservations\/[^/]+$/, ['GET']],
  [/^\/reservations\/[^/]+\/cancel$/, ['POST']],
  [/^\/reservations\/[^/]+\/messages$/, ['GET']],
  [/^\/stays\/[^/]+\/assign-unit$/, ['POST']],
  [/^\/guests$/, ['GET']],
  [/^\/guests\/[^/]+$/, ['PATCH']],
  [/^\/site$/, ['GET']],
  [/^\/site\/pages$/, ['POST']],
  [/^\/site\/pages\/[^/]+$/, ['PUT']],
  [/^\/site\/pages\/[^/]+\/blocks$/, ['PUT']],
  [/^\/(calendar|business-day|front-desk\/board|housekeeping\/board|reports\/(occupancy|revenue|daily|tourist-tax))$/, ['GET']],
  // Read-only routes a key may GET (no writes are built on them). Folio: only the stay's folio and its documents, never /payments.
  [/^\/(settings\/(business|online|portal)|users|cleaners|hub\/status|ical\/(conflicts|feeds)|pos\/devices|site\/versions)$/, ['GET']],
  [/^\/stays\/[^/]+\/(check-out-preview|change-dates-preview)$/, ['GET']],
  [/^\/reservations\/[^/]+\/card-links$/, ['GET']],
  [/^\/(booking-requests(\/count)?|business-days(\/[^/]+)?|companies(\/[^/]+)?|maintenance\/issues|legal-profile|folio-documents\/[^/]+|stays\/[^/]+\/folio(\/documents)?)$/, ['GET']],
];

// Everything an operator route lives under; keys and sign-in never. Checked on the final path, after encoding.
// A POS path must be under /api/v1 and in one of the POS areas above. A hotel path (kind 'hotel') must match HOTEL_PATHS.
// A hotel path is checked together with its method (required: without it the hotel check refuses).
export function assertSafePath(path: string, kind?: 'hotel', method?: string): void {
  const segments = path.split('/');
  const dots = segments.some((p) => p === '.' || p === '..');
  if (kind === 'hotel') {
    if (dots || !method || !HOTEL_PATHS.some(([re, ms]) => re.test(path) && ms.includes(method))) throw new Error('path_not_allowed');
    return;
  }
  const admin = path.startsWith('/admin/v1/') && !FORBIDDEN_PATH.test(path);
  const pos =
    path.startsWith(`${POS_PREFIX}/`) &&
    (POS_AREAS.has(segments[3] ?? '') || (method === 'GET' && POS_READ_ONLY_AREAS.has(segments[3] ?? '')));
  if (dots || !(admin || pos)) throw new Error('path_not_allowed');
}

export function buildPath(tool: ToolDef, args: Record<string, unknown>, template = tool.path, method = tool.method): string {
  const path =
    (tool.pos ? POS_PREFIX : tool.hotel ? '' : '/admin/v1') +
    template.replace(/:(\w+)/g, (_m, name: string) => {
      const v = args[name];
      if (typeof v !== 'string' || !PATH_PARAM_RE.test(v)) throw new Error('bad_path_param');
      return encodeURIComponent(v);
    });
  assertSafePath(path, tool.hotel ? 'hotel' : undefined, method);
  return path;
}

function stripKeys(v: unknown, keys: readonly string[]): unknown {
  if (Array.isArray(v)) return v.map((x) => stripKeys(x, keys));
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => !keys.includes(k)).map(([k, x]) => [k, stripKeys(x, keys)]));
  }
  return v;
}

function redactBody(tool: ToolDef, body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const out: Record<string, unknown> = { ...(body as Record<string, unknown>) };
  for (const k of tool.redact) if (k in out) out[k] = '[hidden]';
  return out;
}

export class Dispatcher {
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly maxChars: number;
  private readonly base: string;

  constructor(private readonly o: DispatcherOptions) {
    this.fetchFn = o.fetchFn ?? fetch;
    this.now = o.now ?? Date.now;
    this.maxChars = o.maxChars ?? MAX_CHARS;
    this.base = o.upstreamUrl.replace(/\/+$/, '');
  }

  // One cheap read at session start, so a made-up "mk_..." string cannot occupy a session slot. Only admin-api
  // knows keys: 401 means unknown, expired or revoked; 403 (key valid, scope too small) and 429 still mean "valid".
  async probe(apiKey: string): Promise<'ok' | 'invalid' | 'unavailable'> {
    try {
      const r = await this.upstream('GET', '/admin/v1/dashboard', undefined, apiKey, undefined);
      if (r.status === 401) return 'invalid';
      return r.status >= 500 ? 'unavailable' : 'ok';
    } catch {
      return 'unavailable';
    }
  }

  // True when POS tools are available (a validated list of restaurants was given).
  get posEnabled(): boolean {
    return this.o.pos !== undefined;
  }

  // True when hotel tools are available (a validated list of hotels was given).
  get hotelsEnabled(): boolean {
    return this.o.hotels !== undefined;
  }

  // POS tools only: the caller's own admin key must pass a probe that admin-api itself answers (its scope and role
  // checks run before any handler, and nothing is written). A probe passes ONLY on its one expected answer; every
  // other answer, including 403 "forbidden" (the operator's role) and anything unforeseen, is a refusal (fails closed).
  //   read:      GET /admin/v1/dashboard -> 200 (read scope).
  //   change:    GET /admin/v1/operators?limit=1 -> 200, then PATCH /admin/v1/clients/<nil> {} -> 422.
  // Owner decision: POS changes are for the operator with the owner role only. Only the owner holds permission
  // operator.manage (0001_init.sql), and GET /operators needs just that and the read scope, so it separates the owner
  // from sales/support/finance/readonly without a TOTP code (PATCH /operators/:id demands a fresh code and a missing one
  // counts toward revoking the key). The PATCH proves the sensitive scope: it ends 422 "nothing to change" before any
  // database access. A key needs the read and the sensitive scope for a POS change.
  // `label` names what the call is meant for in the messages: the POS of a restaurant or a hotel (same rule for both).
  private async requireScope(apiKey: string, cls: ToolDef['cls'], label: 'POS' | 'hotel' = 'POS'): Promise<ToolResult | null> {
    const change = cls !== 'read';
    const cap = label === 'POS' ? 'POS' : 'Hotel';
    const probes = change
      ? [
          { method: 'GET', path: '/admin/v1/operators?limit=1', body: undefined, expect: 200, scope: 'read' },
          { method: 'PATCH', path: `/admin/v1/clients/${NIL_CLIENT}`, body: {}, expect: 422, scope: 'sensitive' },
        ]
      : [{ method: 'GET', path: '/admin/v1/dashboard', body: undefined, expect: 200, scope: 'read' }];
    for (const probe of probes) {
      let res: UpstreamResult;
      try {
        res = await this.upstream(probe.method, probe.path, probe.body, apiKey, undefined);
      } catch {
        return fail('upstream_unreachable', `admin-api did not answer, so the key could not be checked. Nothing was sent to the ${label}.`, 502);
      }
      if (res.status === probe.expect) continue;
      const code = typeof (res.json as { code?: unknown } | undefined)?.code === 'string' ? (res.json as { code: string }).code : '';
      if (res.status === 401) return fail('api_key_invalid', `This MCP key is no longer valid (revoked or expired). Nothing was sent to the ${label}.`, 401);
      if (res.status === 429) return fail('rate_limited', `This MCP key is rate limited. Try again in a minute. Nothing was sent to the ${label}.`, 429);
      if (res.status >= 500) return fail('upstream_unreachable', `admin-api could not check the key. Nothing was sent to the ${label}.`, 502);
      if (res.status === 403 && (code === 'scope_insufficient' || code === 'api_key_not_allowed')) {
        return fail('scope_insufficient', `This MCP key does not have the ${probe.scope} scope that ${label} ${change ? 'changes (read and sensitive)' : 'reads'} need. Nothing was sent to the ${label}.`, 403);
      }
      if (res.status === 403) {
        return fail('forbidden', change ? `${cap} changes are allowed only for an operator with the owner role. Nothing was sent to the ${label}.` : `The operator of this key may not read the admin data needed to use ${label} tools. Nothing was sent to the ${label}.`, 403);
      }
      return fail('scope_check_failed', `The key could not be checked (unexpected answer from admin-api). Nothing was sent to the ${label}.`, 403);
    }
    return null;
  }

  async call(name: string, rawArgs: unknown, ctx: CallContext): Promise<ToolResult> {
    const tool = toolByName(name) ?? (this.o.pos ? posToolByName(name) : undefined) ?? (this.o.hotels ? hotelToolByName(name) : undefined);
    if (!tool && posToolByName(name)) return fail('pos_not_configured', 'POS nije podešen: this server has no list of POS restaurants (MCP_POS_UPSTREAMS_FILE).');
    if (!tool && hotelToolByName(name)) return fail('hotel_not_configured', 'Hotel nije podešen: this server has no list of hotels (MCP_HOTEL_UPSTREAMS_FILE).');
    if (!tool) return fail('unknown_tool', 'No such tool.');
    // Every tool refuses a field it does not know (for example an e-mail on an employee) instead of dropping it
    // silently. server.ts hands the raw arguments over (the SDK would otherwise strip the field before this check).
    const parsed = z.object(shapeOf(tool)).strict().safeParse(rawArgs ?? {});
    if (!parsed.success) {
      return fail('invalid_arguments', parsed.error.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; '));
    }
    const args = parsed.data as Record<string, unknown>;
    let target: PosUpstream | undefined;
    const meta = tool.pos ?? tool.hotel;
    if (meta) {
      const label = tool.hotel ? 'hotel' : 'POS';
      const registry = (tool.hotel ? this.o.hotels : this.o.pos) as PosRegistry;
      const denied = Object.entries(meta.denyValues ?? {}).find(([k, vs]) => vs.includes(String(args[k]).toLowerCase()));
      if (denied) return fail('not_allowed_for_pos_key', `${denied[0]} "${String(args[denied[0]])}" cannot be changed through a ${label} key. Nothing was sent.`, 403);
      const gate = await this.requireScope(ctx.apiKey, tool.cls === 'read' ? 'read' : 'sensitive', label);
      if (gate) return gate;
      if (meta.local) return { text: JSON.stringify(tool.hotel ? { hotels: registry.names() } : { restaurants: registry.names() }), isError: false };
      const wanted = String(tool.hotel ? args.hotel : args.restaurant);
      // Reading may name a part of the name; writing needs the whole name so a change cannot land on the wrong object.
      const pick = tool.cls === 'read' ? registry.resolve(wanted) : registry.resolveExact(wanted);
      if (!pick.ok) return fail(pick.code, pick.message);
      target = pick.upstream;
    }
    if (tool.cls !== 'sensitive') return this.run(tool, args, ctx, target);

    // The part of the call a confirmation is bound to: everything except the one-use code and the token itself.
    const { totp, confirm_token: token, ...params } = args;
    const keyHash = keyHashOf(ctx.apiKey);

    if (typeof token === 'string') {
      if (tool.totp && !totp) return fail('totp_required', 'This action needs the current TOTP code (parameter totp). Ask the human for it and repeat the call; the confirm_token is still unused.');
      const r = this.o.store.consume(token, tool.name, params, keyHash);
      if (!r.ok) {
        const why: Record<string, string> = {
          unknown_or_used: 'The confirm_token is unknown or was already used.',
          expired: 'The confirm_token expired (valid 5 minutes).',
          mismatch: 'The confirm_token belongs to other parameters or another key.',
          malformed: 'The confirm_token is not valid.',
        };
        return fail('confirm_token_invalid', `${why[r.reason]} Nothing was changed. Call again without confirm_token to get a new preview.`);
      }
      return this.run(tool, args, ctx, target);
    }

    if (ctx.elicit) {
      if (tool.totp && !totp) return fail('totp_required', 'This action needs the current TOTP code (parameter totp). Ask the human for it and repeat the call.');
      const preview = await this.preview(tool, params, ctx, target);
      let answer: 'accept' | 'decline' | 'cancel';
      try {
        answer = await ctx.elicit(preview);
      } catch {
        return fail('confirmation_failed', 'The confirmation form could not be shown or answered. Nothing was changed.');
      }
      if (answer !== 'accept') return { text: 'Not confirmed by the human. Nothing was changed.', isError: false };
      // The human's "yes" does not replace the check: the key or the operator's role may have changed while the form was open.
      if (tool.pos || tool.hotel) {
        const again = await this.requireScope(ctx.apiKey, 'sensitive', tool.hotel ? 'hotel' : 'POS');
        if (again) return again;
      }
      return this.run(tool, args, ctx, target);
    }

    const preview = await this.preview(tool, params, ctx, target);
    const { token: issued } = this.o.store.issue(tool.name, params, keyHash);
    return {
      text: JSON.stringify({
        status: 'confirmation_required',
        message: 'Nothing was changed. Show the preview to the human. To execute, call this tool again with exactly the same parameters plus confirm_token (valid 5 minutes, one use).' + (tool.totp ? ' The second call also needs the current TOTP code in parameter totp.' : ''),
        preview: JSON.parse(preview) as unknown,
        confirm_token: issued,
      }),
      isError: false,
    };
  }

  // Before and after of a sensitive call. "Before" is read live from the API with the caller's own key where the
  // tool has a read route; "after" is exactly what would be sent.
  private async preview(tool: ToolDef, params: Record<string, unknown>, ctx: CallContext, target?: PosUpstream): Promise<string> {
    const req = this.request(tool, params);
    let before: unknown = null;
    let current: unknown;
    if (tool.before) {
      // A failed read never changes anything and never breaks the call: the preview says it is unavailable.
      try {
        const path = buildPath(tool, params, tool.before, 'GET') + (tool.beforeQuery ? `?${tool.beforeQuery(params)}` : '');
        const res = await this.upstream('GET', path, undefined, target?.key ?? ctx.apiKey, undefined, target?.url, tool.hotel ? 'hotel' : undefined);
        if (res.status >= 200 && res.status < 300) {
          current = scrubValue(cleanse(res.json, ctx, target));
          before = this.pickBefore(tool, current, params);
        } else {
          before = { unavailable: true, status: res.status };
        }
      } catch {
        current = undefined;
        before = { unavailable: true };
      }
    }
    const details = tool.lookups ? await this.lookups(tool, params, ctx, target) : undefined;
    const after = redactBody(tool, req.body);
    let notice: string | undefined;
    try {
      notice = tool.notice?.(params, current);
    } catch {
      notice = undefined;
    }
    return JSON.stringify({
      action: tool.title,
      tool: tool.name,
      ...(target ? { [tool.hotel ? 'hotel' : 'restaurant']: target.name } : {}),
      route: `${tool.method} ${req.path}${req.query ? `?${req.query}` : ''}`,
      before,
      ...(details ? { details } : {}),
      after: after ?? null,
      ...(notice ? { notice } : {}),
      'class': tool.cls,
    });
  }

  // The tool's own read-only lookups, each on its own: one that fails says "unavailable" and never breaks the preview.
  // Answers are read once per path, with the same key and the same path check as every other call.
  private async lookups(tool: ToolDef, params: Record<string, unknown>, ctx: CallContext, target?: PosUpstream): Promise<Record<string, unknown>> {
    const cache = new Map<string, Promise<unknown>>();
    const read = (path: string): Promise<unknown> => {
      let hit = cache.get(path);
      if (!hit) {
        hit = this.upstream('GET', path, undefined, target?.key ?? ctx.apiKey, undefined, target?.url, tool.hotel ? 'hotel' : undefined).then((res) => {
          if (res.status < 200 || res.status >= 300) throw new Error('lookup_failed');
          return scrubValue(cleanse(res.json, ctx, target));
        });
        cache.set(path, hit);
      }
      return hit;
    };
    const out: Record<string, unknown> = {};
    for (const [name, fn] of Object.entries(tool.lookups ?? {})) {
      try {
        out[name] = await fn(params, read);
      } catch {
        out[name] = { unavailable: true };
      }
    }
    return out;
  }

  private pickBefore(tool: ToolDef, current: unknown, params: Record<string, unknown>): unknown {
    if (tool.beforeView) return tool.beforeView(current, params);
    if (current && typeof current === 'object' && !Array.isArray(current)) {
      const keys = tool.beforeKeys
        ? tool.beforeKeys.filter((k) => k in (current as Record<string, unknown>))
        : tool.body.filter((k) => k in (current as Record<string, unknown>) && params[k] !== undefined);
      if (keys.length > 0 || tool.beforeKeys) return Object.fromEntries(keys.map((k) => [k, (current as Record<string, unknown>)[k]]));
    }
    const text = JSON.stringify(current) ?? 'null';
    return text.length > PREVIEW_BEFORE_CHARS ? `${text.slice(0, PREVIEW_BEFORE_CHARS)} [truncated]` : current;
  }

  private request(tool: ToolDef, args: Record<string, unknown>): { path: string; query: string; body: unknown } {
    const path = buildPath(tool, args);
    const q = new URLSearchParams();
    for (const k of tool.query) if (args[k] !== undefined) q.set(k, String(args[k]));
    if (tool.list) {
      const limit = Math.min(typeof args.limit === 'number' ? args.limit : DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
      q.set('limit', String(limit));
      if (typeof args.cursor === 'string') q.set('cursor', args.cursor);
    }
    let body: unknown;
    if (tool.rawBodyField) {
      body = args[tool.rawBodyField];
    } else if (tool.method === 'POST' || tool.method === 'PATCH' || tool.method === 'PUT') {
      const b: Record<string, unknown> = { ...(tool.fixedBody ?? {}) };
      for (const k of tool.body) if (args[k] !== undefined) b[k] = args[k];
      if (tool.body.length > 0 || tool.fixedBody) body = b;
    }
    return { path, query: q.toString(), body };
  }

  private async upstream(
    method: string,
    pathAndQuery: string,
    body: unknown,
    apiKey: string,
    totp: unknown,
    // A POS restaurant's or hotel's address; admin-api's own address when left out.
    base: string = this.base,
    kind?: 'hotel',
  ): Promise<UpstreamResult> {
    assertSafePath(pathAndQuery.split('?')[0], kind, method);
    const headers: Record<string, string> = { authorization: `Bearer ${apiKey}`, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (typeof totp === 'string') headers['x-totp'] = totp;
    const res = await this.fetchFn(`${base}${pathAndQuery}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(this.o.timeoutMs ?? 20_000),
    });
    const text = await res.text();
    let json: unknown = undefined;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text, retryAfter: res.headers.get('retry-after') };
  }

  // Sends the call to admin-api and shapes the answer. Used for read, write, and an executed sensitive call.
  private async run(tool: ToolDef, args: Record<string, unknown>, ctx: CallContext, target?: PosUpstream): Promise<ToolResult> {
    // The caller's own admin key prefix, for the log and the notice (the audit trail of who asked). For a POS tool
    // the restaurant name is added; the POS key and the POS address are never logged.
    const prefix = ctx.apiKey.slice(0, 7);
    // The route is the template (/employees/:id): no ids, no query, no restaurant address.
    const where = target ? { [tool.hotel ? 'hotel' : 'restaurant']: target.name, route: `${tool.method} ${tool.path}` } : {};
    const title = target ? `${tool.title} [${target.name}]` : tool.title;
    const who = target ? (tool.hotel ? `The hotel ${target.name}` : `The POS of ${target.name}`) : 'admin-api';
    let res: UpstreamResult;
    try {
      const req = this.request(tool, args);
      res = await this.upstream(tool.method, req.query ? `${req.path}?${req.query}` : req.path, req.body, target?.key ?? ctx.apiKey, args.totp, target?.url, tool.hotel ? 'hotel' : undefined);
    } catch (err) {
      this.o.log(JSON.stringify({ evt: 'tool', tool: tool.name, cls: tool.cls, status: 'upstream_unreachable', key: prefix, ...where }));
      // A sensitive request that may have left (timeout, reset) has an unknown outcome: tell the owner to check.
      // A refused connection or an unknown host never reached the API, so nothing happened and nothing is sent.
      if (tool.cls === 'sensitive' && !neverSent(err)) {
        await this.o.notifier.send(unknownOutcomeText(tool.name, title, prefix, new Date(this.now())));
      }
      return fail('upstream_unreachable', `${who} did not answer. Nothing may have been changed; check before repeating.`, 502);
    }
    this.o.log(JSON.stringify({ evt: 'tool', tool: tool.name, cls: tool.cls, status: res.status, key: prefix, ...where }));

    if (res.status < 200 || res.status >= 300) {
      const j = (res.json && typeof res.json === 'object' ? res.json : {}) as { code?: unknown; message?: unknown; retryAfterSeconds?: unknown };
      const code = typeof j.code === 'string' ? j.code : `http_${res.status}`;
      // A POS (NestJS) answers with a message that may be a list of validation problems.
      const said = typeof j.message === 'string' ? j.message : Array.isArray(j.message) ? j.message.filter((m): m is string => typeof m === 'string').join('; ') : '';
      let message = said || 'The API refused the request.';
      message = scrubString(cleanseText(message, ctx, target)).slice(0, 500);
      if (target && tool.hotel && res.status === 401) {
        return fail('hotel_key_rejected', `${who} refused its automation key (revoked, expired, or its owner lost the owner role). The hotel owner must create a new key and the hotel list must be updated. Nothing was changed.`, 401);
      }
      if (target && res.status === 401) {
        return fail('pos_key_rejected', `The POS of ${target.name} refused its key (revoked, expired or its owner changed). The restaurant owner must create a new POS key and the server list must be updated. Nothing was changed.`, 401);
      }
      if (res.status === 429 && code === 'totp_locked') {
        const fromHeader = Number(res.retryAfter);
        const secs = typeof j.retryAfterSeconds === 'number' ? j.retryAfterSeconds : Number.isFinite(fromHeader) && fromHeader > 0 ? fromHeader : undefined;
        const lasting = secs === undefined ? '' : ` for about ${secs} seconds`;
        return {
          text: JSON.stringify({
            error: {
              status: 429,
              code: 'totp_locked',
              ...(secs === undefined ? {} : { retryAfterSeconds: secs }),
              message: `TOTP checking is temporarily locked${lasting}, after too many wrong codes. Do NOT retry before the lock expires and do NOT ask the human for a new code while it lasts: every try is refused. Nothing was changed. Tell the human to wait.`,
            },
          }),
          isError: true,
        };
      }
      if (res.status === 401 && code === 'totp_required') {
        message =
          'The TOTP code is wrong, missing or expired. Nothing was changed, and the confirm_token used for this call is spent. The FIFTH wrong code permanently revokes this MCP key (it does not lock the owner out); wrong codes are counted for the whole life of the key and are not reset by time or by a correct code. Do not guess and do not repeat codes. After one wrong code, ask the human for a fresh code at most once, then request a new preview.';
      }
      if (res.status === 401 && code === 'api_key_invalid') {
        message =
          'This MCP key is no longer valid: it was revoked (for example after five wrong TOTP codes) or it has expired. This is not a wrong-code error. Do not retry with this key and do not try other codes. The owner must create a new key in the admin panel (signed-in session with TOTP) and put it into the connector. Nothing was changed.';
      }
      const r = fail(code, message, res.status);
      if (res.status === 429 && res.retryAfter) {
        const parsed = JSON.parse(r.text) as { error: Record<string, unknown> };
        parsed.error.retryAfter = res.retryAfter;
        return { text: JSON.stringify(parsed), isError: true };
      }
      return r;
    }

    if (tool.cls === 'sensitive') {
      await this.o.notifier.send(noticeText(tool.name, title, prefix, new Date(this.now())));
    }

    // A read of one record by id that answers with nothing (an empty body, 204 or null) found nothing: never report
    // that as a success. Only routes with an id in the path: a route without one (business day, site, legal profile)
    // may answer null on purpose, "there is none".
    if (tool.method === 'GET' && tool.path.includes('/:') && (res.status === 204 || !res.text.trim() || res.json === null)) {
      return fail('not_found', 'Nothing was found for that id.', 404);
    }

    // A route without a limit: return only the first maxItems and say how many there are.
    const capped = tool.maxItems && Array.isArray(res.json) && res.json.length > tool.maxItems;
    const body = capped
      ? JSON.stringify({ truncated: true, total: (res.json as unknown[]).length, returned: tool.maxItems, items: (res.json as unknown[]).slice(0, tool.maxItems) })
      : tool.strip?.length && res.json !== undefined
        ? JSON.stringify(stripKeys(res.json, tool.strip))
        : res.text;
    let out = res.status === 204 || !body ? JSON.stringify({ ok: true, status: res.status }) : scrubText(cleanseText(body, ctx, target));
    if (out.length > this.maxChars) {
      if (tool.method === 'GET') {
        return fail('response_too_large', `The answer has ${out.length} characters, over the ${this.maxChars} limit. Repeat with a smaller limit or a narrower filter.`);
      }
      // The action already happened: report success, trim only the echo.
      out = JSON.stringify({ ok: true, status: res.status, truncated: true, note: 'The answer was too large to return; the change was made.' });
    }
    return { text: out, isError: false };
  }
}
