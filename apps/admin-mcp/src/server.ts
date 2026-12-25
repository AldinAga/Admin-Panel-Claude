import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { keyHashOf } from './confirm';
import { CallContext, Dispatcher } from './dispatcher';
import { HOTEL_TOOLS } from './hotel-tools';
import { POS_TOOLS } from './pos-tools';
import { TOOLS, shapeOf } from './tools';

// Wires the dispatcher to the MCP SDK and to Node's http server. Streamable HTTP only.
//
// Sessions: the transport is stateful because form elicitation (a question to the human) is answered by a
// separate POST that must reach the same transport. A session remembers only the SHA-256 hash of the key that
// opened it; the key itself is read from the Authorization header of every request and never stored.
// Sessions live in process memory (a restart drops them; clients start a new one), are capped and expire when idle.

const KEY_RE = /^Bearer (mk_[A-Za-z0-9_-]{16,128})$/;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_SESSIONS = 100;
const MAX_SESSIONS_PER_KEY = 10;
const SESSION_IDLE_MS = 30 * 60 * 1000;
const ELICIT_TIMEOUT_MS = 5 * 60 * 1000;
const URL_KEY_PARAMS = new Set(['key', 'api_key', 'apikey', 'token', 'access_token', 'authorization', 'auth', 'bearer', 'mk']);

export interface ServerOptions {
  dispatcher: Dispatcher;
  log: (line: string) => void;
  now?: () => number;
  // Limits; tests lower them. Defaults: 100 sessions in all, 10 per key.
  maxSessions?: number;
  maxSessionsPerKey?: number;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  keyHash: string;
  last: number;
}

interface LooseServer {
  registerTool(
    name: string,
    config: { title: string; description: string; inputSchema: unknown; annotations: Record<string, unknown> },
    cb: (args: Record<string, unknown>, extra: { requestId?: unknown; requestInfo?: { headers?: Record<string, string | string[] | undefined> } }) => Promise<unknown>,
  ): unknown;
}

interface LooseLowLevel {
  getClientCapabilities(): { elicitation?: { form?: unknown } } | undefined;
  elicitInput(params: unknown, options?: unknown): Promise<{ action: string; content?: Record<string, unknown> }>;
}

export function bearerKey(header: string | string[] | undefined): string | null {
  const v = Array.isArray(header) ? header[0] : header;
  const m = v ? KEY_RE.exec(v) : null;
  return m ? m[1] : null;
}

const noKey = {
  content: [{ type: 'text', text: JSON.stringify({ error: { status: 401, code: 'key_required', message: 'Authorization: Bearer mk_... header is required on every request.' } }) }],
  isError: true,
};

export function createMcpServer(dispatcher: Dispatcher): McpServer {
  const server = new McpServer({ name: 'ald1n-admin', version: '0.1.0' });
  const low = server.server as unknown as LooseLowLevel;
  const reg = server as unknown as LooseServer;

  // POS tools exist only when a list of restaurants was configured (MCP_POS_UPSTREAMS_FILE), hotel tools only when a
  // list of hotels was (MCP_HOTEL_UPSTREAMS_FILE).
  for (const tool of [...TOOLS, ...(dispatcher.posEnabled ? POS_TOOLS : []), ...(dispatcher.hotelsEnabled ? HOTEL_TOOLS : [])]) {
    const note =
      tool.cls === 'read'
        ? ''
        : tool.cls === 'sensitive'
          ? ' Sensitive: the first call only returns a preview (or asks the human in a form); executing needs the confirmation.'
          : '';
    reg.registerTool(
      tool.name,
      {
        title: tool.title,
        description: `${tool.description}${note}`,
        // A raw shape would make the SDK wrap it in a plain z.object and silently strip every field it does not know
        // before the callback runs, so the dispatcher's strict check (invalid_arguments) would never see it.
        // passthrough keeps the unknown fields; the dispatcher refuses them with a clear error.
        inputSchema: z.object(shapeOf(tool)).passthrough(),
        annotations: tool.cls === 'read' ? { readOnlyHint: true } : { destructiveHint: true },
      },
      async (args, extra) => {
        const apiKey = bearerKey(extra.requestInfo?.headers?.authorization);
        if (!apiKey) return noKey;
        const ctx: CallContext = { apiKey };
        if (low.getClientCapabilities()?.elicitation?.form !== undefined) {
          ctx.elicit = async (message) => {
            const r = await low.elicitInput(
              {
                mode: 'form',
                message,
                requestedSchema: {
                  type: 'object',
                  properties: { confirm: { type: 'boolean', title: 'Confirm', description: 'Tick to execute exactly this change.', default: false } },
                  required: ['confirm'],
                },
              },
              { relatedRequestId: extra.requestId, timeout: ELICIT_TIMEOUT_MS },
            );
            if (r.action === 'accept') return r.content?.confirm === true ? 'accept' : 'decline';
            return r.action === 'decline' ? 'decline' : 'cancel';
          };
        }
        const r = await dispatcher.call(tool.name, args, ctx);
        return { content: [{ type: 'text', text: r.text }], isError: r.isError };
      },
    );
  }
  return server;
}

function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

const rpcError = (code: number, message: string) => ({ jsonrpc: '2.0', error: { code, message }, id: null });

// A key must never travel in the URL: it would land in proxy and access logs. Refuse before anything else.
export function urlCarriesKey(rawUrl: string): boolean {
  let decoded = rawUrl;
  try {
    decoded = decodeURIComponent(rawUrl);
  } catch {
    // keep the raw text
  }
  if (/mk_/i.test(rawUrl) || /mk_/i.test(decoded)) return true;
  const q = rawUrl.indexOf('?');
  if (q < 0) return false;
  for (const k of new URLSearchParams(rawUrl.slice(q + 1)).keys()) if (URL_KEY_PARAMS.has(k.toLowerCase())) return true;
  return false;
}

async function readJson(req: http.IncomingMessage): Promise<{ ok: true; body: unknown } | { ok: false; status: number }> {
  // The size is known up front for an ordinary request; refuse it without reading anything.
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return { ok: false, status: 413 };
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    // Past the limit nothing is kept. The rest is read and thrown away (up to a hard stop) so the answer can still
    // reach the client; leaving the loop early would destroy the connection under it.
    if (size > MAX_BODY_BYTES) {
      if (size > MAX_BODY_BYTES * 8) return { ok: false, status: 413 };
      chunks.length = 0;
      continue;
    }
    chunks.push(c as Buffer);
  }
  if (size > MAX_BODY_BYTES) return { ok: false, status: 413 };
  try {
    return { ok: true, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch {
    return { ok: false, status: 400 };
  }
}

export interface RunningServer {
  server: http.Server;
  close(): Promise<void>;
}

export function createHttpServer(o: ServerOptions): RunningServer {
  const now = o.now ?? Date.now;
  const sessions = new Map<string, Session>();
  const maxSessions = o.maxSessions ?? MAX_SESSIONS;
  const maxPerKey = o.maxSessionsPerKey ?? MAX_SESSIONS_PER_KEY;
  // Initializes that passed the limits but have not registered a session yet, so a burst cannot overshoot them.
  const pendingByKey = new Map<string, number>();
  let pendingTotal = 0;

  const sweep = setInterval(() => {
    for (const [id, s] of sessions) {
      if (now() - s.last > SESSION_IDLE_MS) {
        sessions.delete(id);
        void s.transport.close().catch(() => undefined);
      }
    }
  }, 60_000);
  sweep.unref();

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const rawUrl = req.url ?? '/';
    if (urlCarriesKey(rawUrl)) {
      // Not echoed anywhere: neither the URL nor the value is logged or returned.
      return send(res, 400, { error: { code: 'key_in_url', message: 'Keys are accepted only in the Authorization header, never in the URL.' } });
    }
    const pathname = rawUrl.split('?')[0];
    if (pathname === '/health') return send(res, 200, { status: 'ok' });
    if (pathname !== '/mcp') return send(res, 404, { error: { code: 'not_found', message: 'Not found.' } });

    const apiKey = bearerKey(req.headers.authorization);
    if (!apiKey) {
      return send(res, 401, { error: { code: 'key_required', message: 'Authorization: Bearer mk_... header is required.' } }, { 'www-authenticate': 'Bearer' });
    }
    if (req.method !== 'POST' && req.method !== 'GET' && req.method !== 'DELETE') {
      return send(res, 405, rpcError(-32000, 'Method not allowed.'), { allow: 'GET, POST, DELETE' });
    }
    const keyHash = keyHashOf(apiKey);

    // Everything that can refuse the caller runs BEFORE the body (up to 2 MiB) is read: the session and its key,
    // the session limits, and the key itself (one cheap read at admin-api). Node drops an unread body on its own.
    const readBody = async (): Promise<{ ok: true; body: unknown } | { ok: false }> => {
      if (req.method !== 'POST') return { ok: true, body: undefined };
      const parsed = await readJson(req);
      if (parsed.ok) return parsed;
      send(res, parsed.status, rpcError(parsed.status === 413 ? -32000 : -32700, parsed.status === 413 ? 'Request too large.' : 'Invalid JSON.'));
      return { ok: false };
    };

    const sid = req.headers['mcp-session-id'];
    if (typeof sid === 'string') {
      const s = sessions.get(sid);
      if (!s) return send(res, 404, rpcError(-32001, 'Session not found. Start a new session.'));
      if (s.keyHash !== keyHash) return send(res, 403, rpcError(-32000, 'This session belongs to another key.'));
      s.last = now();
      const got = await readBody();
      if (!got.ok) return;
      return s.transport.handleRequest(req, res, got.body);
    }

    if (req.method !== 'POST') return send(res, 400, rpcError(-32000, 'Missing session. Send an initialize request first.'));
    const ofKey = (): number => [...sessions.values()].filter((x) => x.keyHash === keyHash).length + (pendingByKey.get(keyHash) ?? 0);
    if (sessions.size + pendingTotal >= maxSessions) return send(res, 503, rpcError(-32000, 'Too many sessions. Try again later.'));
    if (ofKey() >= maxPerKey) {
      return send(
        res,
        429,
        { error: { code: 'too_many_sessions_for_key', message: `This key already has ${maxPerKey} open sessions. Close an old session (DELETE /mcp with its Mcp-Session-Id) or wait up to 30 minutes for idle ones to expire.` } },
        { 'retry-after': '60' },
      );
    }
    pendingByKey.set(keyHash, (pendingByKey.get(keyHash) ?? 0) + 1);
    pendingTotal += 1;
    try {
      const verdict = await o.dispatcher.probe(apiKey);
      if (verdict === 'invalid') {
        return send(res, 401, { error: { code: 'key_invalid', message: 'The key is unknown, expired or revoked.' } }, { 'www-authenticate': 'Bearer' });
      }
      if (verdict === 'unavailable') return send(res, 503, rpcError(-32000, 'admin-api is not reachable. Try again later.'));
      const got = await readBody();
      if (!got.ok) return;
      if (!isInitializeRequest(got.body)) return send(res, 400, rpcError(-32000, 'Missing session. Send an initialize request first.'));

      const mcp = createMcpServer(o.dispatcher);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id: string) => {
          sessions.set(id, { transport, keyHash, last: now() });
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) sessions.delete(transport.sessionId);
      };
      await mcp.connect(transport);
      return await transport.handleRequest(req, res, got.body);
    } finally {
      pendingTotal -= 1;
      const left = (pendingByKey.get(keyHash) ?? 1) - 1;
      if (left <= 0) pendingByKey.delete(keyHash);
      else pendingByKey.set(keyHash, left);
    }
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      o.log('request failed');
      if (!res.headersSent) send(res, 500, rpcError(-32603, 'Internal error.'));
      else res.end();
    });
  });

  return {
    server,
    close: async () => {
      clearInterval(sweep);
      await Promise.all([...sessions.values()].map((s) => s.transport.close().catch(() => undefined)));
      sessions.clear();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
