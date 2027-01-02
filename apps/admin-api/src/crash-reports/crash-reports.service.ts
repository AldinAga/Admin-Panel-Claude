import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { DomainError } from '../common/errors';
import { afterCursor, parseCursor, parseLimit, single, toPage } from '../common/pagination';
import { asRecord, optionalText, rejectUnknownFields, requiredText, unprocessable, UUID } from '../common/validation';
import { redactText } from '../common/redact';
import { DB, Db } from '../db/database.module';
import * as schema from '../db/schema';
import type { InstallationRow } from '../installation-api/installation-auth.guard';

// Wire contract of phase 3 (plan, "Wire contract").
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface CrashReportItem {
  id: string;
  installationId: string;
  installationName: string;
  clientName: string;
  product: string;
  version: string;
  occurredAt: string;
  receivedAt: string;
  message: string;
}

export interface CrashReportDetail extends CrashReportItem {
  stack: string | null;
  context: Record<string, unknown>;
}

export const MAX_BODY_BYTES = 65_536;
const FIELDS = ['product', 'version', 'occurredAt', 'message', 'stack', 'context', 'reportId'] as const;
// Same allowance as the heartbeat timestamps: a clock a little ahead is not a lie.
const FUTURE_SKEW_MS = 5 * 60_000;
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function occurredAt(v: unknown): Date {
  const d = typeof v === 'string' && ISO_WITH_OFFSET.test(v) ? new Date(v) : null;
  if (!d || Number.isNaN(d.getTime())) {
    throw unprocessable('Polje "occurredAt" mora biti ISO-8601 vreme sa pomakom.', 'invalid_timestamp');
  }
  if (d.getTime() > Date.now() + FUTURE_SKEW_MS) {
    throw unprocessable('Polje "occurredAt" ne sme biti u budućnosti.', 'invalid_timestamp');
  }
  return d;
}

// Deeper than any real context; the walkers below recurse, so this keeps a nested body from a 500.
const MAX_DEPTH = 64;

function depthOk(v: unknown, d = 0): boolean {
  if (typeof v !== 'object' || v === null) return true;
  if (d >= MAX_DEPTH) return false;
  return (Array.isArray(v) ? v : Object.values(v)).every((x) => depthOk(x, d + 1));
}

// Walks the decoded value: U+0000 in any string or key (not the escaped text).
function hasNul(v: unknown): boolean {
  if (typeof v === 'string') return v.includes('\0');
  if (Array.isArray(v)) return v.some(hasNul);
  if (typeof v === 'object' && v !== null) return Object.entries(v).some(([k, x]) => k.includes('\0') || hasNul(x));
  return false;
}

const SECRET_KEY = /token|secret|password|authorization|api_?key|cookie|session|private_?key/i;
// A POS context can carry credentials; keep the shape, drop the value.
function scrub(v: unknown): unknown {
  if (typeof v === 'string') return redactText(v);
  if (Array.isArray(v)) return v.map(scrub);
  if (typeof v === 'object' && v !== null) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_KEY.test(k) ? '[redacted]' : scrub(x)]));
  }
  return v;
}

function uuidFilter(name: string, raw: unknown): string | undefined {
  const v = single(name, raw);
  if (v === undefined) return undefined;
  if (!UUID.test(v)) throw new DomainError('validation_error', `Parametar "${name}" mora biti ispravan identifikator.`, 400);
  return v;
}

@Injectable()
export class CrashReportsService {
  constructor(@Inject(DB) private readonly db: Db) {}

  // `rawBodyBytes` is the length of the raw body: the 64 KiB cap is checked on
  // the bytes sent, not on the parsed value (D12).
  async intake(installation: InstallationRow, body: unknown, rawBodyBytes: number): Promise<{ id: string }> {
    if (rawBodyBytes > MAX_BODY_BYTES) {
      throw new DomainError('payload_too_large', 'Zahtev je prevelik.', 413);
    }
    const b = asRecord(body);
    rejectUnknownFields(b, FIELDS);
    const product = requiredText('product', b.product, 64);
    const version = requiredText('version', b.version, 64);
    const when = occurredAt(b.occurredAt);
    const message = requiredText('message', b.message, 2000);
    const stack = optionalText('stack', b.stack, 32_000);
    const reportId = b.reportId === undefined ? null : b.reportId;
    if (reportId !== null && (typeof reportId !== 'string' || !UUID.test(reportId))) {
      throw unprocessable('Polje "reportId" mora biti UUID.');
    }
    const context = b.context ?? {};
    if (typeof context !== 'object' || context === null || Array.isArray(context)) {
      throw unprocessable('Polje "context" mora biti JSON objekat.');
    }
    if (!depthOk(b)) throw unprocessable('Polje "context" je previše duboko ugneždeno.');
    // PostgreSQL text and jsonb cannot hold U+0000; refuse it instead of a 500.
    if (hasNul(b)) throw unprocessable('Tekst ne sme sadržati nulti znak.');

    const [{ key }] = await this.db
      .select({ key: schema.product.key })
      .from(schema.subscription)
      .innerJoin(schema.product, eq(schema.product.id, schema.subscription.productId))
      .where(eq(schema.subscription.id, installation.subscriptionId));
    if (product !== key) {
      throw unprocessable('Proizvod u izveštaju ne odgovara proizvodu instalacije.', 'product_mismatch');
    }

    const [row] = await this.db
      .insert(schema.crashReport)
      .values({ installationId: installation.id, product, version, occurredAt: when, message: redactText(message), stack: stack === null ? null : redactText(stack), context: scrub(context) as Record<string, unknown>, reportId })
      .onConflictDoNothing()
      .returning({ id: schema.crashReport.id });
    if (row) return { id: row.id };
    // Only (installation, reportId) can conflict: a repeat of an earlier delivery.
    const [seen] = await this.db
      .select({ id: schema.crashReport.id })
      .from(schema.crashReport)
      .where(and(eq(schema.crashReport.installationId, installation.id), eq(schema.crashReport.reportId, reportId!)));
    // The earlier row is gone (a purge raced the retry): the client can resend with a new reportId.
    if (!seen) throw new DomainError('crash_report_conflict', 'Izveštaj je već primljen, ali više nije dostupan; pošaljite ga ponovo.', 409);
    return { id: seen.id };
  }

  private select() {
    const c = schema.crashReport;
    return this.db
      .select({
        id: c.id,
        installationId: c.installationId,
        installationName: schema.installation.name,
        clientName: schema.client.name,
        product: c.product,
        version: c.version,
        occurredAt: c.occurredAt,
        receivedAt: c.createdAt,
        message: c.message,
        stack: c.stack,
        context: c.context,
        ts: sql<string>`${c.createdAt}::text`,
      })
      .from(c)
      .innerJoin(schema.installation, eq(schema.installation.id, c.installationId))
      .innerJoin(schema.subscription, eq(schema.subscription.id, schema.installation.subscriptionId))
      .innerJoin(schema.client, eq(schema.client.id, schema.subscription.clientId));
  }

  private item(r: Awaited<ReturnType<CrashReportsService['select']>>[number]): CrashReportItem {
    return {
      id: r.id,
      installationId: r.installationId,
      installationName: r.installationName,
      clientName: r.clientName,
      product: r.product,
      version: r.version,
      occurredAt: r.occurredAt.toISOString(),
      receivedAt: r.receivedAt.toISOString(),
      // Rows stored before intake redacted by value are cleaned on the way out; the stored row is left as it is.
      message: redactText(r.message),
    };
  }

  async list(query: Record<string, unknown>): Promise<Page<CrashReportItem>> {
    const limit = parseLimit(query.limit);
    const cursor = parseCursor(query.cursor);
    const productId = uuidFilter('productId', query.productId);
    const installationId = uuidFilter('installationId', query.installationId);
    const c = schema.crashReport;
    const rows = await this.select()
      .where(
        and(
          productId ? eq(schema.subscription.productId, productId) : undefined,
          installationId ? eq(c.installationId, installationId) : undefined,
          afterCursor(c.createdAt, c.id, cursor),
        ),
      )
      .orderBy(desc(c.createdAt), desc(c.id))
      .limit(limit + 1);
    return toPage(rows.map((r) => ({ item: this.item(r), ts: r.ts, id: r.id })), limit);
  }

  async get(id: string): Promise<CrashReportDetail> {
    const notFound = () => new DomainError('crash_report_not_found', 'Izveštaj o padu nije pronađen.', 404);
    if (!UUID.test(id)) throw notFound();
    const [r] = await this.select().where(eq(schema.crashReport.id, id));
    if (!r) throw notFound();
    return { ...this.item(r), stack: r.stack === null ? null : redactText(r.stack), context: scrub(r.context) as Record<string, unknown> };
  }
}
