import { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { seedBankImportLine, seedBillable, seedIssuedInvoice } from './billing-fixtures';

const HEAD = 'datum;iznos;valuta;uplatilac;racun;poziv_na_broj;svrha;id_transakcije';

describe('bank imports (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let fin: string;
  const http = () => request(app.getHttpServer());
  const post = (path: string, token: string, body: unknown = {}) => http().post(`/admin/v1/${path}`).set('Authorization', `Bearer ${token}`).send(body as object);
  const get = (path: string, token: string) => http().get(`/admin/v1/${path}`).set('Authorization', `Bearer ${token}`);
  const upload = (token: string, filename: string, rows: string[]) => post('bank-imports', token, { filename, content: [HEAD, ...rows].join('\n') });
  const count = async (table: string) => Number((await db.execute<{ n: number }>(sql.raw(`SELECT count(*)::int AS n FROM ${table}`))).rows[0].n);

  beforeEach(async () => {
    ({ app, db } = await createTestApp());
    const op = await seedOperator(db, { email: 'finance@example.rs', roles: ['finance'] });
    fin = await loginToken(app, op);
  });
  afterEach(async () => {
    await app.close();
  });

  // Two issued invoices the bank lines can point at: one for 100.000,00 and one for 50.000,00.
  async function seedTwoInvoices() {
    const a = await seedBillable(db);
    const b = await seedBillable(db);
    const ia = await seedIssuedInvoice(db, { subscriptionId: a.subscriptionId, totalMinor: 10_000_000, reference: '12202600001' });
    const ib = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 5_000_000, reference: '12202600002' });
    return { ia, ib };
  }

  it('imports a file: counts, line statuses, suggestions and one audit row', async () => {
    const { ia, ib } = await seedTwoInvoices();
    const res = await upload(fin, 'izvod-decembar.csv', [
      '05.12.2026;100.000,00;RSD;Prvi doo;160-1-00;97 12-2026-00001;Faktura 1;',
      '05.12.2026;20.000,00;RSD;Drugi doo;160-2-00;12202600002;Akontacija;',
      '06.12.2026;1.500,00;RSD;Treci;160-3-00;;Nepoznato;',
      '06.12.2026;-700,00;RSD;Banka;;;Provizija;',
    ]);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ filename: 'izvod-decembar.csv', lineCount: 4, creditCount: 3, skippedDebits: 1, duplicates: 0, posted: 0, suggested: 2, unmatched: 1, ignored: 0 });

    const lines = await get(`bank-imports/${res.body.id}/lines`, fin);
    expect(lines.status).toBe(200);
    expect(lines.body.items).toHaveLength(3);
    const [l1, l2, l3] = lines.body.items;
    expect([l1.lineNo, l2.lineNo, l3.lineNo]).toEqual([1, 2, 3]);
    expect(l1).toMatchObject({ status: 'suggested', matchExact: true, amountMinor: 10_000_000, currency: 'RSD', bankTxId: null, paymentId: null });
    expect(l1.suggestedInvoice).toMatchObject({ id: ia.invoiceId, number: ia.number, openMinor: 10_000_000 });
    expect(l1.suggestedInvoice.clientName).toMatch(/^Klijent /);
    expect(l2).toMatchObject({ status: 'suggested', matchExact: false });
    expect(l2.suggestedInvoice).toMatchObject({ id: ib.invoiceId, openMinor: 5_000_000 });
    expect(l3).toMatchObject({ status: 'unmatched', matchExact: false, suggestedInvoice: null });

    const audit = await db.execute<{ action: string; after: Record<string, number> }>(sql`SELECT action, after FROM audit_event WHERE action = 'bank_import.create'`);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].after).toMatchObject({ lineCount: 4, creditCount: 3, skippedDebits: 1, duplicates: 0 });

    const list = await get('bank-imports', fin);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0].id).toBe(res.body.id);
    const onlyUnmatched = await get(`bank-imports/${res.body.id}/lines?status=unmatched`, fin);
    expect(onlyUnmatched.body.items.map((l: { lineNo: number }) => l.lineNo)).toEqual([3]);
  });

  it('pages lines by line number', async () => {
    const rows = Array.from({ length: 5 }, (_, i) => `05.12.2026;${i + 1},00;RSD;;;;;`);
    const imp = await upload(fin, 'x.csv', rows);
    const p1 = await get(`bank-imports/${imp.body.id}/lines?limit=2`, fin);
    expect(p1.body.items.map((l: { lineNo: number }) => l.lineNo)).toEqual([1, 2]);
    const p2 = await get(`bank-imports/${imp.body.id}/lines?limit=2&cursor=${p1.body.nextCursor}`, fin);
    expect(p2.body.items.map((l: { lineNo: number }) => l.lineNo)).toEqual([3, 4]);
    const p3 = await get(`bank-imports/${imp.body.id}/lines?limit=2&cursor=${p2.body.nextCursor}`, fin);
    expect(p3.body.items.map((l: { lineNo: number }) => l.lineNo)).toEqual([5]);
    expect(p3.body.nextCursor).toBeNull();
  });

  describe('an import cannot count money twice (Review Focus 6)', () => {
    it('refuses the same file again and stores nothing for it', async () => {
      const rows = ['05.12.2026;10,00;RSD;A;1;2;x;'];
      const first = await upload(fin, 'a.csv', rows);
      expect(first.status).toBe(201);
      const again = await upload(fin, 'kopija.csv', rows);
      expect([again.status, again.body.code]).toEqual([409, 'import_exists']);
      expect(await count('bank_import')).toBe(1);
      expect(await count('bank_statement_line')).toBe(1);
    });

    it('stores a line repeated in a second file as duplicate and the rest as new', async () => {
      const repeated = '05.12.2026;10,00;RSD;A;1;2;x;';
      const first = await upload(fin, 'a.csv', [repeated, '05.12.2026;20,00;RSD;B;1;2;y;']);
      const second = await upload(fin, 'b.csv', [repeated, '07.12.2026;30,00;RSD;C;1;2;z;']);
      expect(second.status).toBe(201);
      expect(second.body).toMatchObject({ lineCount: 2, creditCount: 2, duplicates: 1, unmatched: 1 });
      const lines = await get(`bank-imports/${second.body.id}/lines`, fin);
      expect(lines.body.items.map((l: { status: string }) => l.status)).toEqual(['duplicate', 'unmatched']);
      expect(first.body.id).not.toBe(second.body.id);

      // A duplicate is never offered: it cannot be ignored (or posted) either.
      const dup = lines.body.items[0];
      const ignored = await post(`bank-imports/${second.body.id}/lines/${dup.id}/ignore`, fin);
      expect([ignored.status, ignored.body.code]).toEqual([409, 'line_not_open']);
    });

    it('keeps two identical transfers of one file as two lines, and recognises both in an overlapping export', async () => {
      const twin = '05.12.2026;10,00;RSD;A;1;2;x;';
      const first = await upload(fin, 'a.csv', [twin, twin]);
      expect(first.body).toMatchObject({ unmatched: 2, duplicates: 0 });
      const second = await upload(fin, 'b.csv', [twin, twin, '08.12.2026;5,00;RSD;;;;;']);
      expect(second.body).toMatchObject({ duplicates: 2, unmatched: 1 });
    });

    it('treats a repeated bank transaction id with the same date and amount as a duplicate even when the text differs', async () => {
      await upload(fin, 'a.csv', ['05.12.2026;10,00;RSD;A;1;2;x;TX-77']);
      const second = await upload(fin, 'b.csv', ['05.12.2026;10,00;RSD;Drugo ime;9;9;Drugo;TX-77']);
      expect(second.body).toMatchObject({ duplicates: 1, unmatched: 0 });
    });

    it('keeps a line whose bank id was reused on another day', async () => {
      await upload(fin, 'a.csv', ['05.12.2026;10,00;RSD;A;1;2;x;1']);
      const second = await upload(fin, 'b.csv', ['06.12.2026;999,00;RSD;B;9;9;y;1']);
      expect(second.body).toMatchObject({ duplicates: 0, unmatched: 1 });
    });

    it('stores a transaction id repeated inside one file once', async () => {
      const res = await upload(fin, 'a.csv', ['05.12.2026;10,00;RSD;A;1;2;x;TX-5', '05.12.2026;10,00;RSD;A;1;2;x;TX-5']);
      expect(res.body).toMatchObject({ duplicates: 1, unmatched: 1 });
    });

    it('survives two concurrent identical uploads with one import and one 409', async () => {
      const rows = ['05.12.2026;10,00;RSD;A;1;2;x;'];
      const [a, b] = await Promise.all([upload(fin, 'a.csv', rows), upload(fin, 'b.csv', rows)]);
      expect([a.status, b.status].sort()).toEqual([201, 409]);
      expect(await count('bank_import')).toBe(1);
      expect(await count('bank_statement_line')).toBe(1);
    });

    it('stores the shared line once when two overlapping files arrive at the same time', async () => {
      const shared = '05.12.2026;10,00;RSD;A;1;2;x;';
      const [a, b] = await Promise.all([
        upload(fin, 'a.csv', [shared, '06.12.2026;11,00;RSD;;;;;']),
        upload(fin, 'b.csv', [shared, '06.12.2026;12,00;RSD;;;;;']),
      ]);
      expect([a.status, b.status]).toEqual([201, 201]);
      const live = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM bank_statement_line WHERE amount_minor = 1000 AND status <> 'duplicate'`);
      const dups = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM bank_statement_line WHERE amount_minor = 1000 AND status = 'duplicate'`);
      expect([live.rows[0].n, dups.rows[0].n]).toEqual([1, 1]);
      expect(a.body.duplicates + b.body.duplicates).toBe(1);
    });
  });

  it('answers 422 csv_invalid naming the line, and stores nothing', async () => {
    const res = await upload(fin, 'x.csv', ['05.12.2026;10,00;RSD;;;;;', '31.02.2026;10,00;RSD;;;;;']);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('csv_invalid');
    expect(res.body.message).toContain('Red 3, kolona datum');
    expect(await count('bank_import')).toBe(0);
    expect(await count('bank_statement_line')).toBe(0);
  });

  it('validates the request body', async () => {
    expect((await post('bank-imports', fin, { filename: 'a.csv' })).status).toBe(422);
    expect((await post('bank-imports', fin, { content: HEAD })).status).toBe(422);
    expect((await post('bank-imports', fin, { filename: 'f'.repeat(201), content: `${HEAD}\n05.12.2026;1,00;RSD;;;;;` })).status).toBe(422);
  });

  it('reads a Windows-1250 file sent as base64 and refuses text that already holds U+FFFD', async () => {
    // 0x8A is Š and 0x9E is ž in Windows-1250 and invalid as UTF-8.
    const bytes = Buffer.concat([Buffer.from(`${HEAD}\n05.12.2026;10,00;RSD;`, 'latin1'), Buffer.from([0x8a, 0x9e]), Buffer.from(';;;;', 'latin1')]);
    const ok = await post('bank-imports', fin, { filename: 'w.csv', contentBase64: bytes.toString('base64') });
    expect(ok.status).toBe(201);
    const { rows } = await db.execute<{ payer_name: string }>(sql`SELECT payer_name FROM bank_statement_line`);
    expect(rows.map((r) => r.payer_name)).toContain('Šž');
    const bad = await post('bank-imports', fin, { filename: 'x.csv', content: `${HEAD}\n05.12.2026;10,00;RSD;�;;;;` });
    expect(bad.status).toBe(422);
    expect((await post('bank-imports', fin, { filename: 'y.csv', content: HEAD, contentBase64: 'QQ==' })).status).toBe(422);
  });

  it('counts the content in UTF-8 bytes: 524290 bytes in 262145 characters is refused, 524288 bytes is not', async () => {
    const tooBig = await post('bank-imports', fin, { filename: 'v.csv', content: 'č'.repeat(262_145) });
    expect([tooBig.status, tooBig.body.code]).toEqual([413, 'payload_too_large']);
    const atLimit = await post('bank-imports', fin, { filename: 'v.csv', content: 'č'.repeat(262_144) });
    expect(atLimit.status).toBe(422);
    expect(atLimit.body.code).toBe('csv_invalid');
    expect(await count('bank_import')).toBe(0);
  });

  describe('ignore', () => {
    it('moves an open line to ignored once, with audit, and refuses the second time', async () => {
      const imp = await upload(fin, 'a.csv', ['05.12.2026;10,00;RSD;;;;;']);
      const [line] = (await get(`bank-imports/${imp.body.id}/lines`, fin)).body.items;
      const ok = await post(`bank-imports/${imp.body.id}/lines/${line.id}/ignore`, fin);
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ id: line.id, status: 'ignored' });
      const again = await post(`bank-imports/${imp.body.id}/lines/${line.id}/ignore`, fin);
      expect([again.status, again.body.code]).toEqual([409, 'line_not_open']);
      const audit = await db.execute<{ before: { status: string }; after: { status: string } }>(sql`SELECT before, after FROM audit_event WHERE action = 'bank_line.ignore'`);
      expect(audit.rows).toHaveLength(1);
      expect([audit.rows[0].before.status, audit.rows[0].after.status]).toEqual(['unmatched', 'ignored']);
      const list = await get('bank-imports', fin);
      expect(list.body.items[0]).toMatchObject({ ignored: 1, unmatched: 0 });
    });

    it('refuses a posted line, and a line under another import', async () => {
      const op = await seedOperator(db, { email: 'other@example.rs', roles: ['finance'] });
      const posted = await seedBankImportLine(db, op.id, { amountMinor: 100, reference: '1', status: 'posted' });
      const refusal = await post(`bank-imports/${posted.importId}/lines/${posted.lineId}/ignore`, fin);
      expect([refusal.status, refusal.body.code]).toEqual([409, 'line_not_open']);
      const open = await seedBankImportLine(db, op.id, { amountMinor: 100, reference: '1' });
      const wrongImport = await post(`bank-imports/${posted.importId}/lines/${open.lineId}/ignore`, fin);
      expect([wrongImport.status, wrongImport.body.code]).toEqual([409, 'line_not_open']);
      const still = await db.execute<{ status: string }>(sql`SELECT status FROM bank_statement_line WHERE id = ${open.lineId}`);
      expect(still.rows[0].status).toBe('unmatched');
    });

    it('two concurrent ignores give one 200 and one 409 and one audit row', async () => {
      const imp = await upload(fin, 'a.csv', ['05.12.2026;10,00;RSD;;;;;']);
      const [line] = (await get(`bank-imports/${imp.body.id}/lines`, fin)).body.items;
      const [a, b] = await Promise.all([post(`bank-imports/${imp.body.id}/lines/${line.id}/ignore`, fin), post(`bank-imports/${imp.body.id}/lines/${line.id}/ignore`, fin)]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      expect(await count("audit_event WHERE action = 'bank_line.ignore'")).toBe(1);
    });
  });

  it('lets only invoice.write read or write: sales, support and read-only get 403, finance data stays untouched (Review Focus 7)', async () => {
    const imp = await upload(fin, 'a.csv', ['05.12.2026;10,00;RSD;;;;;']);
    const [line] = (await get(`bank-imports/${imp.body.id}/lines`, fin)).body.items;
    const readers: string[] = [];
    for (const role of ['sales', 'support', 'readonly']) {
      const op = await seedOperator(db, { email: `${role}@example.rs`, roles: [role] });
      const token = await loginToken(app, op);
      readers.push(token);
      const create = await upload(token, 'b.csv', ['07.12.2026;99,00;RSD;;;;;']);
      expect([role, create.status]).toEqual([role, 403]);
      const ignore = await post(`bank-imports/${imp.body.id}/lines/${line.id}/ignore`, token);
      expect([role, ignore.status]).toEqual([role, 403]);
      // Statements hold payer names and accounts, so reading them needs invoice.write too (the sidebar gate).
      expect([role, (await get('bank-imports', token)).status]).toEqual([role, 403]);
      expect([role, (await get(`bank-imports/${imp.body.id}/lines`, token)).status]).toEqual([role, 403]);
    }
    expect(readers).toHaveLength(3);
    expect(await count('bank_import')).toBe(1);
    const after = await db.execute<{ status: string }>(sql`SELECT status FROM bank_statement_line WHERE id = ${line.id}`);
    expect(after.rows[0].status).toBe('unmatched');
  });
});
