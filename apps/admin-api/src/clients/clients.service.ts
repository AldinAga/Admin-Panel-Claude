import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, ilike, or, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import { afterCursor, parseCursor, parseLimit, single, toPage } from '../common/pagination';
import {
  asRecord,
  listStatusFilter,
  optionalText,
  rejectUnknownFields,
  requiredText,
  statusOf,
  unprocessable,
  UUID,
} from '../common/validation';
import { DB, Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { Actor } from '../operators/operators.service';

export interface ClientView {
  id: string;
  createdAt: string;
  name: string;
  legalName: string | null;
  pib: string | null;
  registrationNumber: string | null;
  address: string | null;
  contactEmail: string | null;
  sefId: string | null;
  status: string;
  notes: string | null;
}

type Row = typeof schema.client.$inferSelect;
type Fields = Omit<ClientView, 'id' | 'createdAt'>;

const FIELDS = [
  'name',
  'legalName',
  'pib',
  'registrationNumber',
  'address',
  'contactEmail',
  'sefId',
  'notes',
  'status',
] as const;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PIB = /^[0-9]{9}$/;
// The command palette searches with this; a longer string is never a real name and only costs a scan.
const MAX_SEARCH = 100;

const view = (r: Row): ClientView => ({
  id: r.id,
  createdAt: r.createdAt.toISOString(),
  ...auditView(r),
});

// Audit snapshots list fields explicitly (never the row) so a column added to
// client later cannot reach the append-only trail unreviewed.
function auditView(r: Row): Fields {
  return {
    name: r.name,
    legalName: r.legalName,
    pib: r.pib,
    registrationNumber: r.registrationNumber,
    address: r.address,
    contactEmail: r.contactEmail,
    sefId: r.sefId,
    status: r.status,
    notes: r.notes,
  };
}

// Free-text filter for the command palette. The value is bound as a parameter (never concatenated), and LIKE
// metacharacters are escaped so a typed % or _ matches itself instead of turning into a wildcard. PostgreSQL's
// default LIKE escape character is the backslash, so the backslash is escaped first.
function searchPattern(raw: unknown): string | undefined {
  const q = single('q', raw)?.trim();
  if (q === undefined) return undefined;
  if (q === '' || q.length > MAX_SEARCH) {
    throw new DomainError('validation_error', `Parametar "q" mora imati od 1 do ${MAX_SEARCH} znakova.`, 400);
  }
  return `%${q.replace(/[\\%_]/g, '\\$&')}%`;
}

function pibOf(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  // Not trimmed: " 123456789" is a typo to surface, not to silently fix.
  if (typeof v !== 'string' || !PIB.test(v)) {
    throw unprocessable('PIB mora imati tačno 9 cifara.', 'invalid_pib');
  }
  return v;
}

function emailOf(v: unknown): string | null {
  const e = optionalText('contactEmail', v, 254);
  if (e !== null && !EMAIL.test(e)) throw unprocessable('Kontakt email adresa nije ispravna.');
  return e;
}

@Injectable()
export class ClientsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  async create(body: unknown, actor: Actor): Promise<ClientView> {
    const b = asRecord(body);
    rejectUnknownFields(b, FIELDS);
    const values = {
      name: requiredText('name', b.name, 200),
      legalName: optionalText('legalName', b.legalName, 300),
      pib: pibOf(b.pib),
      registrationNumber: optionalText('registrationNumber', b.registrationNumber, 50),
      address: optionalText('address', b.address, 500),
      contactEmail: emailOf(b.contactEmail),
      sefId: optionalText('sefId', b.sefId, 100),
      notes: optionalText('notes', b.notes, 5000),
      status: b.status === undefined ? ('active' as const) : statusOf(b.status),
    };
    return withTransaction(this.db, async (tx) => {
      const [row] = await tx.insert(schema.client).values(values).returning();
      await this.audit.record(tx, {
        actorType: 'operator',
        actorId: actor.id,
        action: 'client.create',
        entityType: 'client',
        entityId: row.id,
        before: null,
        after: auditView(row),
        ip: actor.ip,
      });
      return view(row);
    });
  }

  async list(query: Record<string, unknown>): Promise<{ items: ClientView[]; nextCursor: string | null }> {
    const status = listStatusFilter(query);
    const limit = parseLimit(query.limit);
    const cursor = parseCursor(query.cursor);
    const pattern = searchPattern(query.q);
    const rows = await this.db
      .select({ row: schema.client, ts: sql<string>`${schema.client.createdAt}::text` })
      .from(schema.client)
      .where(
        and(
          status ? eq(schema.client.status, status) : undefined,
          pattern ? or(ilike(schema.client.name, pattern), ilike(schema.client.legalName, pattern)) : undefined,
          afterCursor(schema.client.createdAt, schema.client.id, cursor),
        ),
      )
      .orderBy(desc(schema.client.createdAt), desc(schema.client.id))
      .limit(limit + 1);
    return toPage(
      rows.map((r) => ({ item: view(r.row), ts: r.ts, id: r.row.id })),
      limit,
    );
  }

  // Archived clients stay readable: archiving hides a client from work lists,
  // it never makes its history unreachable.
  async get(id: string): Promise<ClientView> {
    if (!UUID.test(id)) throw this.notFound();
    const [row] = await this.db.select().from(schema.client).where(eq(schema.client.id, id));
    if (!row) throw this.notFound();
    return view(row);
  }

  async patch(id: string, body: unknown, actor: Actor): Promise<ClientView> {
    const b = asRecord(body);
    rejectUnknownFields(b, FIELDS);
    const changes: Partial<Fields> = {};
    if (b.name !== undefined) changes.name = requiredText('name', b.name, 200);
    if (b.legalName !== undefined) changes.legalName = optionalText('legalName', b.legalName, 300);
    if (b.pib !== undefined) changes.pib = pibOf(b.pib);
    if (b.registrationNumber !== undefined) {
      changes.registrationNumber = optionalText('registrationNumber', b.registrationNumber, 50);
    }
    if (b.address !== undefined) changes.address = optionalText('address', b.address, 500);
    if (b.contactEmail !== undefined) changes.contactEmail = emailOf(b.contactEmail);
    if (b.sefId !== undefined) changes.sefId = optionalText('sefId', b.sefId, 100);
    if (b.notes !== undefined) changes.notes = optionalText('notes', b.notes, 5000);
    if (b.status !== undefined) changes.status = statusOf(b.status);
    if (Object.keys(changes).length === 0) throw unprocessable('Navedite bar jedno polje za izmenu.');
    if (!UUID.test(id)) throw this.notFound();

    return withTransaction(this.db, async (tx) => {
      // Row lock so two concurrent patches serialise and each audit event's
      // "before" is the state the other one left, not a stale read.
      const [current] = await tx.select().from(schema.client).where(eq(schema.client.id, id)).for('update');
      if (!current) throw this.notFound();
      const before = auditView(current);
      const after = { ...before, ...changes };
      // A request that changes nothing is not a state change and leaves no event.
      if (JSON.stringify(before) === JSON.stringify(after)) return view(current);
      const [row] = await tx.update(schema.client).set(changes).where(eq(schema.client.id, id)).returning();
      await this.audit.record(tx, {
        actorType: 'operator',
        actorId: actor.id,
        action: 'client.update',
        entityType: 'client',
        entityId: id,
        before,
        after: auditView(row),
        ip: actor.ip,
      });
      return view(row);
    });
  }

  private notFound(): DomainError {
    return new DomainError('client_not_found', 'Klijent nije pronađen.', 404);
  }
}
