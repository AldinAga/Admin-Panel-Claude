import { asRecord, rejectUnknownFields, requiredText, unprocessable } from '../common/validation';
import type { MetricType } from '../products/manifest';

export type ServiceState = 'ok' | 'degraded' | 'down';
export type UpdateStatus = 'succeeded' | 'failed' | 'rolled_back' | 'skipped';

export interface UpdateResult {
  status: UpdateStatus;
  version?: string;
  reason?: string;
  // ISO string, normalised to UTC.
  at: string;
}

export interface HeartbeatFields {
  version: string;
  protocolVersion?: number;
  uptimeSec?: number;
  services?: Record<string, ServiceState>;
  lastBackupAt?: Date;
  errorCount?: number;
  seq?: number;
  updateResult?: UpdateResult;
}

const TOP_FIELDS = ['version', 'protocolVersion', 'uptimeSec', 'services', 'lastBackupAt', 'errorCount', 'seq', 'updateResult', 'metrics'];
const SERVICE_KEY = /^[a-z][a-z0-9_.-]{0,63}$/;
const SERVICE_STATES: readonly string[] = ['ok', 'degraded', 'down'];
const UPDATE_STATUSES: readonly string[] = ['succeeded', 'failed', 'rolled_back', 'skipped'];
// ISO-8601 with an explicit offset; a bare local time has no meaning here.
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const FUTURE_SLACK_MS = 5 * 60_000;
const MAX_SERVICES = 20;
const MAX_METRIC_KEYS = 50;
const MAX_METRIC_BYTES = 4096;

function integer(label: string, v: unknown, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw unprocessable(`Polje "${label}" mora biti ceo broj od ${min} do ${max}.`);
  }
  return v;
}

function timestamp(label: string, v: unknown, now: number): Date {
  const bad = () => unprocessable(`Polje "${label}" mora biti ISO-8601 vreme sa pomakom (ne više od 5 minuta u budućnosti).`, 'invalid_timestamp');
  if (typeof v !== 'string' || !ISO_WITH_OFFSET.test(v)) throw bad();
  const ms = Date.parse(v);
  if (Number.isNaN(ms) || ms > now + FUTURE_SLACK_MS) throw bad();
  return new Date(ms);
}

function parseServices(v: unknown): Record<string, ServiceState> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw unprocessable('Polje "services" mora biti objekat.');
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > MAX_SERVICES) throw unprocessable(`Polje "services" može imati najviše ${MAX_SERVICES} ključeva.`);
  const out: Record<string, ServiceState> = {};
  for (const [k, state] of entries) {
    if (!SERVICE_KEY.test(k)) throw unprocessable(`Ključ servisa "${k}" nije ispravan.`);
    if (typeof state !== 'string' || !SERVICE_STATES.includes(state)) throw unprocessable(`Stanje servisa "${k}" mora biti ok, degraded ili down.`);
    out[k] = state as ServiceState;
  }
  return out;
}

// PostgreSQL text and jsonb cannot hold NUL; an optional free-text field with one
// (or over its limit) is dropped and counted, never allowed to fail the beat.
const optionalFreeText = (v: unknown, max: number): string | undefined => {
  if (typeof v !== 'string' || v.includes('\0')) return undefined;
  const t = v.trim();
  return t === '' || t.length > max ? undefined : t;
};

function parseUpdateResult(v: unknown, now: number): { value: UpdateResult; dropped: number } {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw unprocessable('Polje "updateResult" mora biti objekat.');
  const u = v as Record<string, unknown>;
  rejectUnknownFields(u, ['status', 'version', 'reason', 'at']);
  if (typeof u.status !== 'string' || !UPDATE_STATUSES.includes(u.status)) {
    throw unprocessable('Polje "updateResult.status" mora biti succeeded, failed, rolled_back ili skipped.');
  }
  const out: UpdateResult = { status: u.status as UpdateStatus, at: timestamp('updateResult.at', u.at, now).toISOString() };
  let dropped = 0;
  for (const [key, max] of [['version', 64], ['reason', 500]] as const) {
    if (u[key] === undefined) continue;
    const text = optionalFreeText(u[key], max);
    if (text === undefined) dropped++;
    else out[key] = text;
  }
  return { value: out, dropped };
}

const matchesType = (type: MetricType['type'], v: unknown): boolean =>
  type === 'number' ? typeof v === 'number' && Number.isFinite(v) : typeof v === type;

// Liveness first (D2): a metrics payload that is too large or has too many keys
// never fails the heartbeat, it is stored as {} with every key counted.
function filterMetrics(raw: unknown, types: MetricType[]): { metrics: Record<string, unknown>; dropped: number } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw unprocessable('Polje "metrics" mora biti objekat.');
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_METRIC_KEYS || Buffer.byteLength(JSON.stringify(raw), 'utf8') > MAX_METRIC_BYTES) {
    return { metrics: {}, dropped: entries.length };
  }
  const declared = new Map(types.map((t) => [t.key, t]));
  const metrics: Record<string, unknown> = {};
  let dropped = 0;
  for (const [k, v] of entries) {
    const t = declared.get(k);
    if (t && matchesType(t.type, v) && !(typeof v === 'string' && v.includes('\0'))) metrics[k] = v;
    else dropped++;
  }
  return { metrics, dropped };
}

// Pure. Throws 422 per the Wire contract; the caller supplies the product's
// declared metric types. `now` is injectable for the "5 minutes ahead" rule.
export function parseHeartbeat(
  body: unknown,
  metricTypes: MetricType[],
  now: number = Date.now(),
): { fields: HeartbeatFields; metrics: Record<string, unknown>; dropped: number } {
  const b = asRecord(body);
  rejectUnknownFields(b, TOP_FIELDS);
  const fields: HeartbeatFields = { version: requiredText('version', b.version, 64) };
  if (fields.version.includes('\0')) throw unprocessable('Polje "version" ne sme sadržati nul-znak.');
  if (b.protocolVersion !== undefined) fields.protocolVersion = integer('protocolVersion', b.protocolVersion, 1, 1_000_000);
  if (b.uptimeSec !== undefined) fields.uptimeSec = integer('uptimeSec', b.uptimeSec, 0, 315_360_000);
  // Optional telemetry never fails the beat for being too big: a counter that keeps
  // climbing while the printer is down must still reach 200 so it can reset.
  if (b.errorCount !== undefined) fields.errorCount = Math.min(integer('errorCount', b.errorCount, 0, Number.MAX_SAFE_INTEGER), 1_000_000);
  // An unusable seq (text, fraction, negative) is dropped like errorCount's overflow: the beat still counts, unnumbered.
  if (b.seq !== undefined) {
    try {
      fields.seq = integer('seq', b.seq, 0, Number.MAX_SAFE_INTEGER);
    } catch {
      // liveness first
    }
  }
  if (b.services !== undefined) fields.services = parseServices(b.services);
  if (b.lastBackupAt !== undefined) fields.lastBackupAt = timestamp('lastBackupAt', b.lastBackupAt, now);
  let optionalDropped = 0;
  if (b.updateResult !== undefined) {
    const u = parseUpdateResult(b.updateResult, now);
    fields.updateResult = u.value;
    optionalDropped = u.dropped;
  }
  const { metrics, dropped } = b.metrics === undefined ? { metrics: {}, dropped: 0 } : filterMetrics(b.metrics, metricTypes);
  return { fields, metrics, dropped: dropped + optionalDropped };
}
