import fs from 'node:fs';

// The list of restaurant POS servers this MCP server may act on: name, base URL and that restaurant's own POS key
// (mk_..., issued by the POS per restaurant). It lives in a file on the NAS (mode 600, path in MCP_POS_UPSTREAMS_FILE),
// never in the repository. Nothing read here is ever put into an answer, an error, a log line, an audit entry or a
// Telegram notice: error messages below name the entry by position and the field, never by value.

export interface PosUpstream {
  name: string;
  // Origin only, no trailing slash, for example https://pos.example.rs
  url: string;
  key: string;
}

export class PosConfigError extends Error {}

const POS_KEY_RE = /^mk_[A-Za-z0-9_-]{16,128}$/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

// Plain http is for hosts that are not on the open internet: loopback, private ranges, .local/.lan/.internal,
// a bare docker service name, or a host with "staging" as a whole word (staging.x.rs, pos-staging.x.rs). Everything else must be https.
export function isPlainHttpHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h.endsWith('.localhost')) return true;
  const m = IPV4.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  if (!h.includes('.')) return true;
  if (/\.(local|lan|internal|home\.arpa)$/.test(h)) return true;
  return /(^|[.-])staging([.-]|$)/.test(h);
}

const bad = (index: number, field: string, why: string): never => {
  throw new PosConfigError(`POS upstreams: entry ${index + 1}, ${field}: ${why}`);
};

function urlOf(v: unknown): URL | null {
  try {
    return new URL(typeof v === 'string' ? v : '');
  } catch {
    return null;
  }
}

export function parsePosUpstreams(text: string): PosUpstream[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new PosConfigError('POS upstreams: the file is not valid JSON');
  }
  if (!Array.isArray(raw) || raw.length === 0) throw new PosConfigError('POS upstreams: the file must hold a non-empty JSON array of {name, url, key}');
  const seen = new Set<string>();
  return raw.map((item, i) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return bad(i, 'entry', 'must be an object {name, url, key}');
    const o = item as Record<string, unknown>;
    for (const k of Object.keys(o)) if (!['name', 'url', 'key'].includes(k)) bad(i, k, 'unknown field');
    const name = typeof o.name === 'string' ? o.name.trim().replace(/\s+/g, ' ') : '';
    if (name.length < 1 || name.length > 100) bad(i, 'name', 'must be 1 to 100 characters');
    if (/mk_|pk_|sk_/.test(name) || /^https?:/i.test(name)) bad(i, 'name', 'must be a restaurant name, not a key or an address');
    const folded = name.toLowerCase();
    if (seen.has(folded)) bad(i, 'name', 'must be unique (case does not matter)');
    seen.add(folded);

    const u = urlOf(o.url);
    if (!u) return bad(i, 'url', 'is not a valid URL');
    if (u.protocol !== 'https:' && u.protocol !== 'http:') bad(i, 'url', 'must be https (or http for a LAN or staging host)');
    if (u.protocol === 'http:' && !isPlainHttpHost(u.hostname)) bad(i, 'url', 'plain http is allowed only for a LAN, loopback or staging host');
    if (u.username || u.password) bad(i, 'url', 'must not carry a user name or password');
    if ((u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) bad(i, 'url', 'must be the address only (no path, query or fragment)');

    if (typeof o.key !== 'string' || !POS_KEY_RE.test(o.key)) bad(i, 'key', 'must be a POS key starting with mk_');
    return { name, url: u.origin, key: o.key as string };
  });
}

export interface LoadOptions {
  readFile?: (path: string) => string;
  statMode?: (path: string) => number;
  platform?: NodeJS.Platform;
  warn?: (line: string) => void;
}

// Reads and validates the file. A file that is group- or world-readable is only warned about (a NAS share can show
// odd modes), the content is always validated.
export function loadPosUpstreams(path: string, o: LoadOptions = {}): PosUpstream[] {
  const read = o.readFile ?? ((p: string) => fs.readFileSync(p, 'utf8'));
  let text: string;
  try {
    text = read(path);
  } catch {
    throw new PosConfigError('POS upstreams: the file named by MCP_POS_UPSTREAMS_FILE cannot be read');
  }
  if ((o.platform ?? process.platform) !== 'win32') {
    try {
      const mode = (o.statMode ?? ((p: string) => fs.statSync(p).mode))(path);
      if ((mode & 0o077) !== 0) o.warn?.('warning: the POS upstreams file is readable by group or others; use chmod 600');
    } catch {
      // the read above already succeeded; a stat failure changes nothing
    }
  }
  return parsePosUpstreams(text);
}

export type PosPick = { ok: true; upstream: PosUpstream } | { ok: false; code: 'restaurant_unknown' | 'restaurant_ambiguous'; message: string };

export class PosRegistry {
  private readonly list: PosUpstream[];
  constructor(list: PosUpstream[]) {
    this.list = list.map((x) => ({ ...x }));
  }

  // Names only: the URL and the key never leave this class except through resolve().
  names(): string[] {
    return this.list.map((x) => x.name);
  }

  // An exact name (any case) wins; otherwise a part of the name that fits exactly one restaurant. The error lists
  // restaurant names and nothing else.
  resolve(input: string): PosPick {
    const q = input.trim().replace(/\s+/g, ' ').toLowerCase();
    const known = `Known restaurants: ${this.names().join(', ')}.`;
    const exact = this.list.find((x) => x.name.toLowerCase() === q);
    if (exact) return { ok: true, upstream: exact };
    const part = q ? this.list.filter((x) => x.name.toLowerCase().includes(q)) : [];
    if (part.length === 1) return { ok: true, upstream: part[0] };
    if (part.length > 1) return { ok: false, code: 'restaurant_ambiguous', message: `More than one restaurant matches. Use the full name: ${part.map((x) => x.name).join(', ')}.` };
    return { ok: false, code: 'restaurant_unknown', message: `No restaurant matches. ${known}` };
  }
}
