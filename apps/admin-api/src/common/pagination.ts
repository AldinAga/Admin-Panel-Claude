import { AnyColumn, SQL, sql } from 'drizzle-orm';
import { DomainError } from './errors';

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

const invalid = (message: string) => new DomainError('validation_error', message, 400);

// A query parameter that must be a single non-empty string if present.
export function single(name: string, v: unknown): string | undefined {
  if (v === undefined) return undefined;
  // ?a=1&a=2 arrives as an array; refuse rather than silently pick one.
  if (typeof v !== 'string' || v === '') throw invalid(`Parametar "${name}" nije ispravan.`);
  return v;
}

// Shared by every list endpoint, the audit feed included.
// `max` lets a machine-facing feed allow bigger pages than the operator lists.
export function parseLimit(raw: unknown, max = MAX_LIMIT): number {
  const s = single('limit', raw);
  if (s === undefined) return DEFAULT_LIMIT;
  if (!/^\d+$/.test(s) || Number(s) < 1) throw invalid('Limit mora biti ceo broj veći od nule.');
  // Over-large requests are clamped, not rejected: asking for more than
  // the cap is a harmless request for "as much as you will give me".
  return Math.min(Number(s), max);
}

// Keyset position of the last row of a page. `ts` is the database's own text
// rendering of created_at, NOT a JS Date: Postgres keeps microseconds and a
// Date would round them, which could skip or repeat rows sharing a millisecond.
export interface Cursor {
  ts: string;
  id: string;
}

const TS = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?[+-](\d{2})(?::(\d{2}))?$/;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A shape match is not enough: Postgres rejects 2026-13-45 99:99:99 with a 500.
// Rebuild the instant and require every calendar field to survive the round trip.
function isRealTimestamp(ts: string): boolean {
  const m = TS.exec(ts);
  if (!m) return false;
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number);
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, sec));
  if (Number.isNaN(date.getTime())) return false;
  const roundTrips =
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === mo - 1 &&
    date.getUTCDate() === d &&
    date.getUTCHours() === h &&
    date.getUTCMinutes() === mi &&
    date.getUTCSeconds() === sec;
  return roundTrips && Number(m[7]) <= 15 && Number(m[8] ?? 0) < 60;
}

export const encodeCursor = (c: Cursor): string => Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');

export function parseCursor(raw: unknown): Cursor | undefined {
  const s = single('cursor', raw);
  if (s === undefined) return undefined;
  try {
    const c = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as Partial<Cursor>;
    if (typeof c.ts === 'string' && typeof c.id === 'string' && isRealTimestamp(c.ts) && ID.test(c.id)) {
      return { ts: c.ts, id: c.id };
    }
  } catch {
    // fall through to the single error below
  }
  throw invalid('Parametar "cursor" nije ispravan.');
}

// Rows strictly after the cursor in (created_at desc, id desc) order.
export function afterCursor(createdAt: AnyColumn, id: AnyColumn, c: Cursor | undefined): SQL | undefined {
  if (!c) return undefined;
  return sql`(${createdAt}, ${id}) < (${c.ts}::timestamptz, ${c.id}::uuid)`;
}

// Rows were fetched with limit + 1: the extra one only proves another page exists.
export function toPage<T>(
  rows: Array<{ item: T; ts: string; id: string }>,
  limit: number,
): { items: T[]; nextCursor: string | null } {
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => r.item),
    nextCursor: rows.length > limit && last ? encodeCursor({ ts: last.ts, id: last.id }) : null,
  };
}

// Lists keyed on a bigserial seq alone (outbox, audit): it is unique and
// monotonic, so unlike the (created_at, id) cursor above it needs no timestamp
// round trip and cannot split rows that share a created_at.
export const encodeSeqCursor = (seq: number): string => Buffer.from(JSON.stringify({ seq }), 'utf8').toString('base64url');

export function parseSeqCursor(raw: unknown): number | undefined {
  const s = single('cursor', raw);
  if (s === undefined) return undefined;
  try {
    const c = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as { seq?: unknown };
    if (typeof c.seq === 'number' && Number.isSafeInteger(c.seq) && c.seq > 0) return c.seq;
  } catch {
    // fall through to the single error below
  }
  throw invalid('Parametar "cursor" nije ispravan.');
}
