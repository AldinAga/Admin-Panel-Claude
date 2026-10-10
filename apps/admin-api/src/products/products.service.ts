import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, ne, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import { afterCursor, parseCursor, parseLimit, toPage } from '../common/pagination';
import {
  asRecord,
  isUniqueViolation,
  listStatusFilter,
  rejectUnknownFields,
  requiredText,
  statusOf,
  unprocessable,
  UUID,
} from '../common/validation';
import { DB, Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { enqueueOutbox, recordSubscriptionChange } from '../licenses/outbox';
import { Actor } from '../operators/operators.service';

export interface ProductView {
  id: string;
  createdAt: string;
  key: string;
  name: string;
  status: string;
  defaultExpiryMode: string;
  deliveryKinds: string[];
  leaseDays: number;
  graceDays: number;
}

type Row = typeof schema.product.$inferSelect;
type Fields = Omit<ProductView, 'id' | 'createdAt'>;

// Same pattern as the CHECK on product.key; validated here first so the caller
// gets a Serbian 422 instead of a constraint-violation 500.
const KEY = /^[a-z][a-z0-9_]{1,31}$/;
const FIELDS = ['name', 'status', 'defaultExpiryMode', 'deliveryKinds', 'leaseDays', 'graceDays'] as const;
const EXPIRY_MODES = ['hard_lock', 'safe_mode'];
const DELIVERY_KINDS = ['on_prem', 'hosted'];

// Explicit allow-list, in a fixed order, for audit snapshots and change detection.
function auditView(r: Row): Fields {
  return {
    key: r.key,
    name: r.name,
    status: r.status,
    defaultExpiryMode: r.defaultExpiryMode,
    deliveryKinds: [...r.deliveryKinds].sort(),
    leaseDays: r.leaseDays,
    graceDays: r.graceDays,
  };
}

const view = (r: Row): ProductView => ({ id: r.id, createdAt: r.createdAt.toISOString(), ...auditView(r) });

function keyOf(v: unknown): string {
  if (typeof v !== 'string' || !KEY.test(v)) {
    throw unprocessable(
      'Ključ proizvoda mora početi malim slovom i sadržati samo mala slova, cifre i donju crtu (2 do 32 karaktera).',
      'invalid_product_key',
    );
  }
  return v;
}

function expiryModeOf(v: unknown): string {
  if (typeof v !== 'string' || !EXPIRY_MODES.includes(v)) {
    throw unprocessable('Režim isteka mora biti "hard_lock" ili "safe_mode".');
  }
  return v;
}

function deliveryKindsOf(v: unknown): string[] {
  if (
    !Array.isArray(v) ||
    v.length === 0 ||
    v.some((k) => typeof k !== 'string' || !DELIVERY_KINDS.includes(k))
  ) {
    throw unprocessable('Načini isporuke moraju biti neprazna lista vrednosti "on_prem" i "hosted".');
  }
  return [...new Set(v as string[])].sort();
}

// The SDK's default licence span is 90 days and the issuer shortens a lease so
// that lease + grace fits it. A product configured beyond that would promise
// more than any installation will honour, so it is refused here (Ruling R16).
export const MAX_LEASE_PLUS_GRACE_DAYS = 90;

function checkSpan(leaseDays: number, graceDays: number): void {
  if (leaseDays + graceDays > MAX_LEASE_PLUS_GRACE_DAYS) {
    throw unprocessable(
      `Zakup (${leaseDays} dana) i odlaganje (${graceDays} dana) zajedno ne smeju biti duži od ${MAX_LEASE_PLUS_GRACE_DAYS} dana.`,
      'lease_grace_too_long',
    );
  }
}

function intOf(label: string, v: unknown, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw unprocessable(`Polje "${label}" mora biti ceo broj od ${min} do ${max}.`);
  }
  return v;
}

@Injectable()
export class ProductsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  async create(body: unknown, actor: Actor): Promise<ProductView> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['key', ...FIELDS]);
    const values: typeof schema.product.$inferInsert = {
      key: keyOf(b.key),
      name: requiredText('name', b.name, 200),
    };
    // Omitted optional fields fall through to the column defaults.
    if (b.status !== undefined) values.status = statusOf(b.status);
    if (b.defaultExpiryMode !== undefined) values.defaultExpiryMode = expiryModeOf(b.defaultExpiryMode);
    if (b.deliveryKinds !== undefined) values.deliveryKinds = deliveryKindsOf(b.deliveryKinds);
    if (b.leaseDays !== undefined) values.leaseDays = intOf('leaseDays', b.leaseDays, 1, MAX_LEASE_PLUS_GRACE_DAYS);
    if (b.graceDays !== undefined) values.graceDays = intOf('graceDays', b.graceDays, 0, 60);

    // Column defaults (30 / 7) count too when a field is omitted.
    checkSpan(values.leaseDays ?? 30, values.graceDays ?? 7);

    try {
      return await withTransaction(this.db, async (tx) => {
        const [row] = await tx.insert(schema.product).values(values).returning();
        await this.audit.record(tx, {
          actorType: 'operator',
          actorId: actor.id,
          action: 'product.create',
          entityType: 'product',
          entityId: row.id,
          before: null,
          after: auditView(row),
          ip: actor.ip,
        });
        return view(row);
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new DomainError('product_key_taken', 'Proizvod sa ovim ključem već postoji.', 409);
      }
      throw err;
    }
  }

  async list(query: Record<string, unknown>): Promise<{ items: ProductView[]; nextCursor: string | null }> {
    const status = listStatusFilter(query);
    const limit = parseLimit(query.limit);
    const cursor = parseCursor(query.cursor);
    const rows = await this.db
      .select({ row: schema.product, ts: sql<string>`${schema.product.createdAt}::text` })
      .from(schema.product)
      .where(
        and(
          status ? eq(schema.product.status, status) : undefined,
          afterCursor(schema.product.createdAt, schema.product.id, cursor),
        ),
      )
      .orderBy(desc(schema.product.createdAt), desc(schema.product.id))
      .limit(limit + 1);
    return toPage(
      rows.map((r) => ({ item: view(r.row), ts: r.ts, id: r.row.id })),
      limit,
    );
  }

  async get(id: string): Promise<ProductView> {
    if (!UUID.test(id)) throw this.notFound();
    const [row] = await this.db.select().from(schema.product).where(eq(schema.product.id, id));
    if (!row) throw this.notFound();
    return view(row);
  }

  async patch(id: string, body: unknown, actor: Actor): Promise<ProductView> {
    const b = asRecord(body);
    // Licenses and manifests refer to the key; changing it would orphan them.
    if (b.key !== undefined) {
      throw unprocessable('Ključ proizvoda se ne može menjati nakon kreiranja.', 'product_key_immutable');
    }
    rejectUnknownFields(b, FIELDS);
    const changes: Partial<Fields> = {};
    if (b.name !== undefined) changes.name = requiredText('name', b.name, 200);
    if (b.status !== undefined) changes.status = statusOf(b.status);
    if (b.defaultExpiryMode !== undefined) changes.defaultExpiryMode = expiryModeOf(b.defaultExpiryMode);
    if (b.deliveryKinds !== undefined) changes.deliveryKinds = deliveryKindsOf(b.deliveryKinds);
    if (b.leaseDays !== undefined) changes.leaseDays = intOf('leaseDays', b.leaseDays, 1, MAX_LEASE_PLUS_GRACE_DAYS);
    if (b.graceDays !== undefined) changes.graceDays = intOf('graceDays', b.graceDays, 0, 60);
    if (Object.keys(changes).length === 0) throw unprocessable('Navedite bar jedno polje za izmenu.');
    if (!UUID.test(id)) throw this.notFound();

    return withTransaction(this.db, async (tx) => {
      // NO KEY UPDATE: excludes other editors of this row without blocking the
      // KEY SHARE locks that plans, subscriptions and installations take on it
      // through their foreign keys.
      const [current] = await tx.select().from(schema.product).where(eq(schema.product.id, id)).for('no key update');
      if (!current) throw this.notFound();
      const before = auditView(current);
      const after = { ...before, ...changes };
      // Only an edit of lease or grace is checked: a legacy row above the cap
      // must stay renamable, and fixing it must be possible field by field.
      if (changes.leaseDays !== undefined || changes.graceDays !== undefined) checkSpan(after.leaseDays, after.graceDays);
      // A request that changes nothing is not a state change and leaves no event.
      if (JSON.stringify(before) === JSON.stringify(after)) return view(current);
      const [row] = await tx.update(schema.product).set(changes).where(eq(schema.product.id, id)).returning();
      await this.audit.record(tx, {
        actorType: 'operator',
        actorId: actor.id,
        action: 'product.update',
        entityType: 'product',
        entityId: id,
        before,
        after: auditView(row),
        ip: actor.ip,
      });

      // Lease, grace and expiry mode are baked into every licence the product's
      // subscriptions get (valid_until, grace_until, expiry_mode) and into the
      // hosted check's graceUntil, so every live subscription must be re-issued
      // and announced on the change feed - in this same transaction, or a crash
      // between the edit and the announcement would leave licences stale for good.
      const affectsLicences =
        row.leaseDays !== current.leaseDays ||
        row.graceDays !== current.graceDays ||
        row.defaultExpiryMode !== current.defaultExpiryMode;
      if (affectsLicences) {
        const live = await tx
          .select({ id: schema.subscription.id, clientId: schema.subscription.clientId })
          .from(schema.subscription)
          .where(and(eq(schema.subscription.productId, id), ne(schema.subscription.status, 'cancelled')))
          .orderBy(schema.subscription.id);
        for (const sub of live) {
          await recordSubscriptionChange(tx, { productId: id, clientId: sub.clientId, subscriptionId: sub.id, kind: 'updated' });
          await enqueueOutbox(tx, 'subscription.changed', { subscriptionId: sub.id });
        }
      }
      return view(row);
    });
  }

  private notFound(): DomainError {
    return new DomainError('product_not_found', 'Proizvod nije pronađen.', 404);
  }
}
