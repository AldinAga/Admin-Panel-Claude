import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// One-time confirmation tokens for sensitive tools.
//
// A token is `<id>.<mac>`. The mac is an HMAC (per-process random secret) over the tool name, the exact
// parameters and the SHA-256 hash of the caller's key, so a token only works for the same call by the same key.
// The store keeps id -> expiry only. It lives in process memory: a restart voids every open token (known limit,
// the caller simply asks again). A token is consumed by the first attempt, right or wrong.

export const CONFIRM_TTL_MS = 5 * 60 * 1000;
const MAX_OPEN_TOKENS = 1000;

export const keyHashOf = (apiKey: string): string => createHash('sha256').update(apiKey).digest('hex');

// Key order must not matter, array order does.
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export type ConfirmFailure = 'unknown_or_used' | 'expired' | 'mismatch' | 'malformed';

export class ConfirmStore {
  private readonly secret = randomBytes(32);
  private readonly open = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  private mac(id: string, tool: string, params: Record<string, unknown>, keyHash: string): string {
    return createHmac('sha256', this.secret).update(`${id}\n${tool}\n${canonicalJson(params)}\n${keyHash}`).digest('base64url');
  }

  private sweep(): void {
    const t = this.now();
    for (const [id, exp] of this.open) if (exp <= t) this.open.delete(id);
  }

  issue(tool: string, params: Record<string, unknown>, keyHash: string): { token: string; expiresAt: number } {
    this.sweep();
    // Cap: the oldest entries go first (Map keeps insertion order).
    while (this.open.size >= MAX_OPEN_TOKENS) {
      const oldest = this.open.keys().next().value as string;
      this.open.delete(oldest);
    }
    const id = randomBytes(16).toString('base64url');
    const expiresAt = this.now() + CONFIRM_TTL_MS;
    this.open.set(id, expiresAt);
    return { token: `${id}.${this.mac(id, tool, params, keyHash)}`, expiresAt };
  }

  // Consumes the token before comparing anything: a wrong guess burns it.
  consume(token: string, tool: string, params: Record<string, unknown>, keyHash: string): { ok: true } | { ok: false; reason: ConfirmFailure } {
    const dot = token.indexOf('.');
    if (dot < 1) return { ok: false, reason: 'malformed' };
    const id = token.slice(0, dot);
    const given = token.slice(dot + 1);
    const exp = this.open.get(id);
    this.open.delete(id);
    if (exp === undefined) return { ok: false, reason: 'unknown_or_used' };
    if (exp <= this.now()) return { ok: false, reason: 'expired' };
    const want = Buffer.from(this.mac(id, tool, params, keyHash));
    const got = Buffer.from(given);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, reason: 'mismatch' };
    return { ok: true };
  }
}
