import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { eq, sql, SQL } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import { encodeCursor, encodeSeqCursor, parseCursor, parseLimit, parseSeqCursor, single } from '../common/pagination';
import { asRecord, isUniqueViolationOn, rejectUnknownFields, requiredText, unprocessable, UUID } from '../common/validation';
import { DB, Db, Tx, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import type { Actor } from '../operators/operators.service';
import { decodeBankCsvBytes, parseBankCsv } from './bank-csv';
import { suggest } from './bank-match';
import type { BankLineStatus, Currency, Page } from './billing-state';
import { BANK_LINE_STATUSES } from './billing-state';

export interface BankImport {
  id: string;
  filename: string;
  createdAt: string;
  lineCount: number;
  creditCount: number;
  skippedDebits: number;
  duplicates: number;
  posted: number;
  suggested: number;
  unmatched: number;
  ignored: number;
}

export interface BankLine {
  id: string;
  lineNo: number;
  bookedOn: string;
  amountMinor: number;
  currency: Currency;
  payerName: string;
  payerAccount: string;
  reference: string;
  purpose: string;
  bankTxId: string | null;
  status: BankLineStatus;
  suggestedInvoice: { id: string; number: string; clientId: string; clientName: string; openMinor: number } | null;
  matchExact: boolean;
  paymentId: string | null;
}

const MAX_CONTENT_BYTES = 524_288;
const DEFAULT_PAGE = 25;
const MAX_PAGE = 100;
const CHUNK = 500;
const invalid = (message: string) => new DomainError('validation_error', message, 400);
const lineNotOpen = () => new DomainError('line_not_open', 'Stavka izvoda više nije otvorena.', 409);

const pageLimit = (raw: unknown) => (raw === undefined ? DEFAULT_PAGE : parseLimit(raw, MAX_PAGE));

function uuidParam(name: string, v: string): string {
  if (!UUID.test(v)) throw invalid(`Parametar "${name}" nije ispravan.`);
  return v;
}

type ImportRow = {
  id: string;
  filename: string;
  created_at: Date | string;
  ts: string;
  line_count: number;
  credit_count: number;
  skipped_debits: number;
  duplicates: number;
  posted: number;
  suggested: number;
  unmatched: number;
  ignored: number;
}

const importView = (r: ImportRow): BankImport => ({
  id: r.id,
  filename: r.filename,
  createdAt: new Date(r.created_at).toISOString(),
  lineCount: r.line_count,
  creditCount: r.credit_count,
  skippedDebits: r.skipped_debits,
  duplicates: r.duplicates,
  posted: r.posted,
  suggested: r.suggested,
  unmatched: r.unmatched,
  ignored: r.ignored,
});

// Per-status counts come from the lines themselves, so they follow every later post or ignore.
function selectImports(db: Db | Tx, where: SQL, limit: number) {
  return db.execute<ImportRow>(
    sql`SELECT bi.id, bi.filename, bi.created_at, bi.created_at::text AS ts, bi.line_count, bi.credit_count, bi.skipped_debits,
               c.duplicates, c.posted, c.suggested, c.unmatched, c.ignored
        FROM bank_import bi
        CROSS JOIN LATERAL (
          SELECT count(*) FILTER (WHERE l.status = 'duplicate')::int AS duplicates,
                 count(*) FILTER (WHERE l.status = 'posted')::int AS posted,
                 count(*) FILTER (WHERE l.status = 'suggested')::int AS suggested,
                 count(*) FILTER (WHERE l.status = 'unmatched')::int AS unmatched,
                 count(*) FILTER (WHERE l.status = 'ignored')::int AS ignored
          FROM bank_statement_line l WHERE l.import_id = bi.id) c
        WHERE ${where}
        ORDER BY bi.created_at DESC, bi.id DESC
        LIMIT ${limit}`,
  );
}

type LineRow = {
  id: string;
  line_no: number;
  booked_on: string;
  amount_minor: string;
  currency: Currency;
  payer_name: string;
  payer_account: string;
  reference: string;
  purpose: string;
  bank_tx_id: string | null;
  status: BankLineStatus;
  match_exact: boolean;
  payment_id: string | null;
  inv_id: string | null;
  inv_number: string | null;
  inv_client_id: string | null;
  inv_client_name: string | null;
  inv_open_minor: string | null;
}

function selectLines(db: Db | Tx, where: SQL, limit: number) {
  return db.execute<LineRow>(
    sql`SELECT l.id, l.line_no, l.booked_on::text AS booked_on, l.amount_minor::text AS amount_minor, l.currency, l.payer_name,
               l.payer_account, l.reference, l.purpose, l.bank_tx_id, l.status, l.match_exact,
               (SELECT p.id FROM payment p WHERE p.bank_line_id = l.id AND p.status = 'posted') AS payment_id,
               i.id AS inv_id, i.number AS inv_number, i.client_id AS inv_client_id, c.name AS inv_client_name,
               (i.total_minor - i.credited_minor - coalesce((SELECT sum(a.amount_minor) FROM payment_allocation a
                                            JOIN payment p ON p.id = a.payment_id
                                            WHERE a.invoice_id = i.id AND p.status = 'posted'), 0))::text AS inv_open_minor
        FROM bank_statement_line l
        LEFT JOIN invoice i ON i.id = l.suggested_invoice_id
        LEFT JOIN client c ON c.id = i.client_id
        WHERE ${where}
        ORDER BY l.line_no
        LIMIT ${limit}`,
  );
}

const lineView = (r: LineRow): BankLine => ({
  id: r.id,
  lineNo: r.line_no,
  bookedOn: r.booked_on,
  amountMinor: Number(r.amount_minor),
  currency: r.currency,
  payerName: r.payer_name,
  payerAccount: r.payer_account,
  reference: r.reference,
  purpose: r.purpose,
  bankTxId: r.bank_tx_id,
  status: r.status,
  suggestedInvoice: r.inv_id
    ? { id: r.inv_id, number: r.inv_number!, clientId: r.inv_client_id!, clientName: r.inv_client_name!, openMinor: Number(r.inv_open_minor) }
    : null,
  matchExact: r.match_exact,
  paymentId: r.payment_id,
});

@Injectable()
export class BankImportsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  async list(query: Record<string, unknown>): Promise<Page<BankImport>> {
    const limit = pageLimit(query.limit);
    const cursor = parseCursor(query.cursor);
    const where = cursor ? sql`(bi.created_at, bi.id) < (${cursor.ts}::timestamptz, ${cursor.id}::uuid)` : sql`true`;
    const { rows } = await selectImports(this.db, where, limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map(importView),
      nextCursor: rows.length > limit && last ? encodeCursor({ ts: last.ts, id: last.id }) : null,
    };
  }

  async create(body: unknown, actor: Actor): Promise<BankImport> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['filename', 'content', 'contentBase64']);
    const filename = requiredText('filename', b.filename, 200);
    // contentBase64 carries the raw file bytes (UTF-8 or Windows-1250); content is text the client already decoded.
    let content: string;
    if (typeof b.contentBase64 === 'string' && b.content === undefined) {
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b.contentBase64)) throw unprocessable('Polje "contentBase64" nije ispravan base64.');
      const bytes = Buffer.from(b.contentBase64, 'base64');
      if (bytes.length > MAX_CONTENT_BYTES) throw new DomainError('payload_too_large', 'Izvod je veći od 512 KiB.', 413);
      content = decodeBankCsvBytes(bytes);
    } else {
      if (typeof b.content !== 'string' || b.contentBase64 !== undefined) throw unprocessable('Polje "content" ili "contentBase64" je obavezno.');
      // Bytes, not characters: č, š and ž take two.
      if (Buffer.byteLength(b.content, 'utf8') > MAX_CONTENT_BYTES) {
        throw new DomainError('payload_too_large', 'Izvod je veći od 512 KiB.', 413);
      }
      // U+FFFD means the client decoded a non-UTF-8 file as UTF-8: names and purposes are already lost.
      if (b.content.includes('�')) throw unprocessable('Datoteka nije u UTF-8. Pošaljite je kao contentBase64.', 'csv_invalid');
      content = b.content;
    }
    const { rows, skippedDebits } = parseBankCsv(content);
    const fileSha = createHash('sha256').update(content, 'utf8').digest('hex');

    return withTransaction(this.db, async (tx) => {
      let importId: string;
      try {
        const [row] = await tx
          .insert(schema.bankImport)
          .values({ createdBy: actor.id, filename, fileSha256: fileSha, lineCount: rows.length + skippedDebits, creditCount: rows.length, skippedDebits, duplicates: 0 })
          .returning({ id: schema.bankImport.id });
        importId = row.id;
      } catch (err) {
        if (isUniqueViolationOn(err, 'bank_import_file_sha256_key')) {
          throw new DomainError('import_exists', 'Ova datoteka je već uvezena.', 409);
        }
        throw err;
      }

      // B15: lines already stored by an earlier import, or repeated inside this file, are duplicates.
      const known = new Set<string>();
      if (rows.length > 0) {
        const found = await tx.execute<{ fingerprint: string }>(
          sql`SELECT fingerprint FROM bank_statement_line WHERE fingerprint IN (${sql.join(rows.map((r) => sql`${r.fingerprint}`), sql`, `)}) AND status <> 'duplicate'`,
        );
        for (const f of found.rows) known.add(f.fingerprint);
      }
      const inFile = new Set<string>();
      const dup = rows.map((r) => {
        const isDup = known.has(r.fingerprint) || inFile.has(r.fingerprint);
        inFile.add(r.fingerprint);
        return isDup;
      });
      const fresh = rows.filter((_, i) => !dup[i]);
      const matches = await suggest(tx, fresh);
      const matchOf = new Map(fresh.map((r, i) => [r.lineNo, matches[i]]));

      const values = rows.map((r, i) => {
        const m = matchOf.get(r.lineNo) ?? null;
        return {
          importId,
          lineNo: r.lineNo,
          bookedOn: r.bookedOn,
          amountMinor: r.amountMinor,
          currency: r.currency,
          payerName: r.payerName,
          payerAccount: r.payerAccount,
          reference: r.reference,
          purpose: r.purpose,
          bankTxId: r.bankTxId,
          fingerprint: r.fingerprint,
          status: dup[i] ? ('duplicate' as const) : m ? ('suggested' as const) : ('unmatched' as const),
          suggestedInvoiceId: dup[i] ? null : (m?.invoiceId ?? null),
          matchExact: dup[i] ? false : (m?.matchExact ?? false),
        };
      });
      await this.insertLines(tx, values);

      const [view] = (await selectImports(tx, sql`bi.id = ${importId}::uuid`, 1)).rows;
      await tx.update(schema.bankImport).set({ duplicates: view.duplicates }).where(eq(schema.bankImport.id, importId));
      await this.audit.record(tx, {
        actorType: 'operator',
        actorId: actor.id,
        action: 'bank_import.create',
        entityType: 'bank_import',
        entityId: importId,
        before: null,
        after: { filename, lineCount: rows.length + skippedDebits, creditCount: rows.length, skippedDebits, duplicates: view.duplicates },
        ip: actor.ip,
      });
      return importView(view);
    });
  }

  // A concurrent overlapping import can win the unique fingerprint between our lookup and our insert.
  // That line is stored as a duplicate instead of failing the whole file: a chunk goes in under one
  // savepoint, and only a chunk that hits the unique index is redone line by line.
  private async insertLines(tx: Tx, values: Array<typeof schema.bankStatementLine.$inferInsert>): Promise<void> {
    for (let i = 0; i < values.length; i += CHUNK) {
      const chunk = values.slice(i, i + CHUNK);
      try {
        await tx.transaction((sp) => sp.insert(schema.bankStatementLine).values(chunk));
      } catch (err) {
        if (!isUniqueViolationOn(err, 'bank_line_fingerprint_uq')) throw err;
        for (const v of chunk) {
          try {
            await tx.transaction((sp) => sp.insert(schema.bankStatementLine).values(v));
          } catch (e) {
            if (!isUniqueViolationOn(e, 'bank_line_fingerprint_uq')) throw e;
            await tx.insert(schema.bankStatementLine).values({ ...v, status: 'duplicate', suggestedInvoiceId: null, matchExact: false });
          }
        }
      }
    }
  }

  async lines(importId: string, query: Record<string, unknown>): Promise<Page<BankLine>> {
    uuidParam('id', importId);
    const limit = pageLimit(query.limit);
    const after = parseSeqCursor(query.cursor);
    const status = single('status', query.status);
    if (status !== undefined && !(BANK_LINE_STATUSES as readonly string[]).includes(status)) throw invalid('Parametar "status" nije ispravan.');
    const conds = [sql`l.import_id = ${importId}::uuid`];
    if (status) conds.push(sql`l.status = ${status}`);
    if (after !== undefined) conds.push(sql`l.line_no > ${after}`);
    const { rows } = await selectLines(this.db, sql.join(conds, sql` AND `), limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return { items: page.map(lineView), nextCursor: rows.length > limit && last ? encodeSeqCursor(last.line_no) : null };
  }

  async ignore(importId: string, lineId: string, actor: Actor): Promise<BankLine> {
    uuidParam('id', importId);
    uuidParam('lineId', lineId);
    return withTransaction(this.db, async (tx) => {
      // Claim, don't check-then-write: only a still-open line of this import can move to ignored.
      const claimed = await tx.execute<{ before_status: string }>(
        sql`UPDATE bank_statement_line l SET status = 'ignored'
            FROM (SELECT id, status FROM bank_statement_line WHERE id = ${lineId}::uuid) old
            WHERE l.id = old.id AND l.import_id = ${importId}::uuid AND l.status IN ('unmatched', 'suggested')
            RETURNING old.status AS before_status`,
      );
      if (claimed.rows.length === 0) throw lineNotOpen();
      await this.audit.record(tx, {
        actorType: 'operator',
        actorId: actor.id,
        action: 'bank_line.ignore',
        entityType: 'bank_statement_line',
        entityId: lineId,
        before: { status: claimed.rows[0].before_status },
        after: { status: 'ignored' },
        ip: actor.ip,
      });
      const [row] = (await selectLines(tx, sql`l.id = ${lineId}::uuid`, 1)).rows;
      return lineView(row);
    });
  }
}
