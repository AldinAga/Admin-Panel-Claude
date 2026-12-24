import { z } from 'zod';
import { ConfirmStore, keyHashOf } from './confirm';
import { scrubString, scrubText, scrubValue } from './redact';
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
const PREVIEW_BEFORE_CHARS = 6000;
const FORBIDDEN_PATH = /\/(api-keys|auth)(\/|$)/i;

const fail = (code: string, message: string, status?: number): ToolResult => ({
  text: JSON.stringify({ error: { ...(status === undefined ? {} : { status }), code, message } }),
  isError: true,
});

// True when the failure happened before any byte of the request could have reached admin-api.
function neverSent(err: unknown): boolean {
  if (err instanceof Error && (err.message === 'bad_path_param' || err.message === 'path_not_allowed')) return true;
  const code = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN';
}

// Everything an operator route lives under; keys and sign-in never. Checked on the final path, after encoding.
export function assertSafePath(path: string): void {
  const segments = path.split('/');
  if (!path.startsWith('/admin/v1/') || segments.some((p) => p === '.' || p === '..') || FORBIDDEN_PATH.test(path)) {
    throw new Error('path_not_allowed');
  }
}

export function buildPath(tool: ToolDef, args: Record<string, unknown>, template = tool.path): string {
  const path =
    '/admin/v1' +
    template.replace(/:(\w+)/g, (_m, name: string) => {
      const v = args[name];
      if (typeof v !== 'string' || !PATH_PARAM_RE.test(v)) throw new Error('bad_path_param');
      return encodeURIComponent(v);
    });
  assertSafePath(path);
  return path;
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

  async call(name: string, rawArgs: unknown, ctx: CallContext): Promise<ToolResult> {
    const tool = toolByName(name);
    if (!tool) return fail('unknown_tool', 'No such tool.');
    const parsed = z.object(shapeOf(tool)).safeParse(rawArgs ?? {});
    if (!parsed.success) {
      return fail('invalid_arguments', parsed.error.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; '));
    }
    const args = parsed.data as Record<string, unknown>;
    if (tool.cls !== 'sensitive') return this.run(tool, args, ctx);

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
      return this.run(tool, args, ctx);
    }

    if (ctx.elicit) {
      if (tool.totp && !totp) return fail('totp_required', 'This action needs the current TOTP code (parameter totp). Ask the human for it and repeat the call.');
      const preview = await this.preview(tool, params, ctx);
      let answer: 'accept' | 'decline' | 'cancel';
      try {
        answer = await ctx.elicit(preview);
      } catch {
        return fail('confirmation_failed', 'The confirmation form could not be shown or answered. Nothing was changed.');
      }
      if (answer !== 'accept') return { text: 'Not confirmed by the human. Nothing was changed.', isError: false };
      return this.run(tool, args, ctx);
    }

    const preview = await this.preview(tool, params, ctx);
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
  private async preview(tool: ToolDef, params: Record<string, unknown>, ctx: CallContext): Promise<string> {
    const req = this.request(tool, params);
    let before: unknown = null;
    if (tool.before) {
      try {
        const path = buildPath(tool, params, tool.before);
        const res = await this.upstream('GET', path, undefined, ctx.apiKey, undefined);
        if (res.status >= 200 && res.status < 300) {
          before = this.pickBefore(tool, scrubValue(res.json), params);
        } else {
          before = { unavailable: true, status: res.status };
        }
      } catch {
        before = { unavailable: true };
      }
    }
    const after = redactBody(tool, req.body);
    return JSON.stringify({
      action: tool.title,
      tool: tool.name,
      route: `${tool.method} ${req.path}${req.query ? `?${req.query}` : ''}`,
      before,
      after: after ?? null,
      'class': tool.cls,
    });
  }

  private pickBefore(tool: ToolDef, current: unknown, params: Record<string, unknown>): unknown {
    if (current && typeof current === 'object' && !Array.isArray(current)) {
      const keys = tool.body.filter((k) => k in (current as Record<string, unknown>) && params[k] !== undefined);
      if (keys.length > 0) return Object.fromEntries(keys.map((k) => [k, (current as Record<string, unknown>)[k]]));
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
    } else if (tool.method === 'POST' || tool.method === 'PATCH') {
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
  ): Promise<UpstreamResult> {
    assertSafePath(pathAndQuery.split('?')[0]);
    const headers: Record<string, string> = { authorization: `Bearer ${apiKey}`, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (typeof totp === 'string') headers['x-totp'] = totp;
    const res = await this.fetchFn(`${this.base}${pathAndQuery}`, {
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
  private async run(tool: ToolDef, args: Record<string, unknown>, ctx: CallContext): Promise<ToolResult> {
    const prefix = ctx.apiKey.slice(0, 7);
    let res: UpstreamResult;
    try {
      const req = this.request(tool, args);
      res = await this.upstream(tool.method, req.query ? `${req.path}?${req.query}` : req.path, req.body, ctx.apiKey, args.totp);
    } catch (err) {
      this.o.log(JSON.stringify({ evt: 'tool', tool: tool.name, cls: tool.cls, status: 'upstream_unreachable', key: prefix }));
      // A sensitive request that may have left (timeout, reset) has an unknown outcome: tell the owner to check.
      // A refused connection or an unknown host never reached admin-api, so nothing happened and nothing is sent.
      if (tool.cls === 'sensitive' && !neverSent(err)) {
        await this.o.notifier.send(unknownOutcomeText(tool.name, tool.title, prefix, new Date(this.now())));
      }
      return fail('upstream_unreachable', 'admin-api did not answer. Nothing may have been changed; check before repeating.', 502);
    }
    this.o.log(JSON.stringify({ evt: 'tool', tool: tool.name, cls: tool.cls, status: res.status, key: prefix }));

    if (res.status < 200 || res.status >= 300) {
      const j = (res.json && typeof res.json === 'object' ? res.json : {}) as { code?: unknown; message?: unknown; retryAfterSeconds?: unknown };
      const code = typeof j.code === 'string' ? j.code : `http_${res.status}`;
      let message = typeof j.message === 'string' ? j.message : 'The API refused the request.';
      message = scrubString(message.split(ctx.apiKey).join('[key]')).slice(0, 500);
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
      await this.o.notifier.send(noticeText(tool.name, tool.title, prefix, new Date(this.now())));
    }

    let out = res.status === 204 || !res.text ? JSON.stringify({ ok: true, status: res.status }) : scrubText(res.text.split(ctx.apiKey).join('[key]'));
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
