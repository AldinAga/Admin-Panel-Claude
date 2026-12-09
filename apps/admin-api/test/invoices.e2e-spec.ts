import { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { BillingConfig } from '../src/config';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { seedBillable, seedIssuedInvoice, seedPayment } from './billing-fixtures';

const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY);
const UNKNOWN = '00000000-0000-0000-0000-000000000001';

describe('invoices (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  const http = () => request(app.getHttpServer());

  afterEach(async () => {
    await app.close();
  });

  async function boot(billing?: Partial<BillingConfig>) {
    ({ app, db } = await createTestApp([], { billing }));
  }
  async function as(role: string) {
    const op = await seedOperator(db, { email: `${role}@example.rs`, roles: [role] });
    return { op, token: await loginToken(app, op) };
  }
  const q = async <T extends Record<string, unknown>>(query: ReturnType<typeof sql>) => (await db.execute<T>(query)).rows;
  const post = (token: string, path: string, body: unknown) =>
    http().post(`/admin/v1/${path}`).set('Authorization', `Bearer ${token}`).send(body as object);

  describe('POST invoices', () => {
    it('issues the next period: period, VAT, delivery states, buyer, seller, line and one audit row', async () => {
      await boot();
      const fin = await as('finance');
      const b = await seedBillable(db, { price: 1_000_000, periodEnd: inDays(3), pib: '101010101', email: 'kupac@example.rs' });
      const res = await post(fin.token, 'invoices', { subscriptionId: b.subscriptionId, mode: 'next' });
      expect(res.status).toBe(201);

      const [sub] = await q<{ ps: string; pe: string; due: string; issue: string }>(sql`
        SELECT to_char(current_period_end AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ps,
               to_char(((current_period_end AT TIME ZONE 'Europe/Belgrade' + interval '1 month') AT TIME ZONE 'Europe/Belgrade') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS pe,
               to_char(current_period_end AT TIME ZONE 'Europe/Belgrade', 'YYYY-MM-DD') AS due,
               to_char(now() AT TIME ZONE 'Europe/Belgrade', 'YYYY-MM-DD') AS issue
        FROM subscription WHERE id = ${b.subscriptionId}`);
      expect(res.body).toMatchObject({
        subscriptionId: b.subscriptionId,
        clientId: b.clientId,
        periodStart: sub.ps,
        periodEnd: sub.pe,
        dueDate: sub.due,
        issueDate: sub.issue,
        currency: 'RSD',
        netMinor: 1_000_000,
        vatMinor: 200_000,
        totalMinor: 1_200_000,
        paidMinor: 0,
        status: 'issued',
        overdue: false,
        vatRateBp: 2000,
        sefStatus: 'pending',
        pdfStatus: 'pending',
        emailStatus: 'pending',
      });
      expect(res.body.number).toMatch(/^\d{4}-00001$/);
      expect(res.body.reference).toMatch(/^[0-9]{17}$/);
      // Six digits of client number, then the invoice number's digits (model 97 control in front).
      expect(res.body.reference.slice(8)).toBe(res.body.number.replace('-', ''));
      expect(res.body.seller).toMatchObject({ paymentCode: '221' });
      expect(res.body.buyer).toMatchObject({ pib: '101010101', email: 'kupac@example.rs' });
      expect(res.body.seller).toMatchObject({ pib: '100000001', account: '160-0000000000001-00' });
      expect(res.body.lines).toHaveLength(1);
      expect(res.body.lines[0]).toMatchObject({ position: 1, quantity: 1, unitPriceMinor: 1_000_000, netMinor: 1_000_000 });
      expect(res.body.lines[0].description).toMatch(/^Proizvod, plan Plan, \d\d\.\d\d\.\d{4}–\d\d\.\d\d\.\d{4}$/);

      const audits = await db.select().from(schema.auditEvent);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ action: 'invoice.issue', actorType: 'operator', actorId: fin.op.id, entityType: 'invoice', entityId: res.body.id });
    });

    it('a yearly plan bills a year; a client without PIB or email gets not_applicable', async () => {
      await boot();
      const fin = await as('finance');
      const yearly = await seedBillable(db, { period: 'year', periodEnd: inDays(2) });
      const bare = await seedBillable(db, { periodEnd: inDays(2), pib: null, email: null });
      const a = await post(fin.token, 'invoices', { subscriptionId: yearly.subscriptionId, mode: 'next' });
      const c = await post(fin.token, 'invoices', { subscriptionId: bare.subscriptionId, mode: 'next' });
      expect([a.status, c.status]).toEqual([201, 201]);
      const [row] = await q<{ ok: boolean }>(sql`
        SELECT (i.period_end = (s.current_period_end AT TIME ZONE 'Europe/Belgrade' + interval '1 year') AT TIME ZONE 'Europe/Belgrade') AS ok
        FROM invoice i JOIN subscription s ON s.id = i.subscription_id WHERE i.id = ${a.body.id}`);
      expect(row.ok).toBe(true);
      expect(c.body).toMatchObject({ sefStatus: 'not_applicable', emailStatus: 'not_applicable', pdfStatus: 'pending' });
    });

    it('VAT 0 keeps the exemption note on the invoice', async () => {
      await boot({ vatRateBp: 0, vatNote: 'Nije u sistemu PDV' });
      const fin = await as('finance');
      const b = await seedBillable(db, { price: 500_000, periodEnd: inDays(2) });
      const res = await post(fin.token, 'invoices', { subscriptionId: b.subscriptionId, mode: 'next' });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ vatMinor: 0, totalMinor: 500_000, vatRateBp: 0, vatNote: 'Nije u sistemu PDV' });
    });

    it('renew starts at Belgrade midnight today and a second renew is refused', async () => {
      await boot();
      const fin = await as('finance');
      const b = await seedBillable(db, { status: 'suspended', periodEnd: inDays(-40) });
      const res = await post(fin.token, 'invoices', { subscriptionId: b.subscriptionId, mode: 'renew' });
      expect(res.status).toBe(201);
      const [row] = await q<{ ok: boolean; due_ok: boolean }>(sql`
        SELECT i.period_start = date_trunc('day', now() AT TIME ZONE 'Europe/Belgrade') AT TIME ZONE 'Europe/Belgrade' AS ok,
               i.due_date = i.issue_date AS due_ok
        FROM invoice i WHERE i.id = ${res.body.id}`);
      expect(row).toEqual({ ok: true, due_ok: true });
      const again = await post(fin.token, 'invoices', { subscriptionId: b.subscriptionId, mode: 'renew' });
      expect(again.status).toBe(409);
      expect(again.body.code).toBe('invoice_exists');
    });

    it('I4: renew is refused while the paid period still runs and while a live invoice already covers today', async () => {
      await boot();
      const fin = await as('finance');
      const running = await seedBillable(db, { status: 'active', periodEnd: inDays(20) });
      const early = await post(fin.token, 'invoices', { subscriptionId: running.subscriptionId, mode: 'renew' });
      expect([early.status, early.body.code]).toEqual([422, 'not_billable']);

      const lapsed = await seedBillable(db, { status: 'past_due', periodEnd: inDays(-3) });
      const next = await post(fin.token, 'invoices', { subscriptionId: lapsed.subscriptionId, mode: 'next' });
      expect(next.status).toBe(201);
      const covered = await post(fin.token, 'invoices', { subscriptionId: lapsed.subscriptionId, mode: 'renew' });
      expect([covered.status, covered.body.code]).toEqual([409, 'invoice_exists']);
      expect(await q(sql`SELECT 1 FROM invoice`)).toHaveLength(1);

      // Once the covering invoice is void, the lapsed subscription can be renewed.
      await post(fin.token, `invoices/${next.body.id}/void`, { reason: 'Pogresna faktura' }).set('X-TOTP', await totpFor(fin.op.totpSecret));
      const renewed = await post(fin.token, 'invoices', { subscriptionId: lapsed.subscriptionId, mode: 'renew' });
      expect(renewed.status).toBe(201);
    });

    it('F4: renew is refused while an older unpaid invoice exists, unless force is true; a paid or void one does not block', async () => {
      await boot();
      const fin = await as('finance');
      const make = async (status: 'issued' | 'paid' | 'void') => {
        const b = await seedBillable(db, { status: 'past_due', periodEnd: inDays(-60) });
        await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000, status });
        return b;
      };
      const unpaid = await make('issued');
      const refused = await post(fin.token, 'invoices', { subscriptionId: unpaid.subscriptionId, mode: 'renew' });
      expect([refused.status, refused.body.code]).toEqual([409, 'unpaid_invoice_exists']);
      expect(await q(sql`SELECT 1 FROM invoice WHERE subscription_id = ${unpaid.subscriptionId}`)).toHaveLength(1);
      const badForce = await post(fin.token, 'invoices', { subscriptionId: unpaid.subscriptionId, mode: 'renew', force: 'yes' });
      expect(badForce.status).toBe(422);
      const forced = await post(fin.token, 'invoices', { subscriptionId: unpaid.subscriptionId, mode: 'renew', force: true });
      expect(forced.status).toBe(201);

      for (const status of ['paid', 'void'] as const) {
        const b = await make(status);
        const res = await post(fin.token, 'invoices', { subscriptionId: b.subscriptionId, mode: 'renew' });
        expect([status, res.status]).toEqual([status, 201]);
      }
    });

    it('a second next for the same period is a 409 invoice_exists, a voided one frees the period', async () => {
      await boot();
      const fin = await as('finance');
      const b = await seedBillable(db, { periodEnd: inDays(2) });
      const first = await post(fin.token, 'invoices', { subscriptionId: b.subscriptionId, mode: 'next' });
      expect(first.status).toBe(201);
      const dup = await post(fin.token, 'invoices', { subscriptionId: b.subscriptionId, mode: 'next' });
      expect([dup.status, dup.body.code]).toEqual([409, 'invoice_exists']);
      await post(fin.token, `invoices/${first.body.id}/void`, { reason: 'Pogresna faktura' }).set('X-TOTP', await totpFor(fin.op.totpSecret));
      const again = await post(fin.token, 'invoices', { subscriptionId: b.subscriptionId, mode: 'next' });
      expect(again.status).toBe(201);
    });

    it('refuses free plans, cancelled subscriptions, a missing seller, unknown subscriptions and bad bodies', async () => {
      await boot();
      const fin = await as('finance');
      const free = await seedBillable(db, { price: 0, periodEnd: inDays(2) });
      const cancelled = await seedBillable(db, { status: 'cancelled', periodEnd: inDays(2) });
      for (const sub of [free, cancelled]) {
        const res = await post(fin.token, 'invoices', { subscriptionId: sub.subscriptionId, mode: 'next' });
        expect([res.status, res.body.code]).toEqual([422, 'not_billable']);
      }
      const missing = await post(fin.token, 'invoices', { subscriptionId: UNKNOWN, mode: 'next' });
      expect([missing.status, missing.body.code]).toEqual([404, 'subscription_not_found']);
      for (const body of [{}, { subscriptionId: 'x', mode: 'next' }, { subscriptionId: UNKNOWN, mode: 'later' }]) {
        const res = await post(fin.token, 'invoices', body);
        expect([res.status, res.body.code]).toEqual([422, 'validation_error']);
      }
      const [{ n }] = await q<{ n: number }>(sql`SELECT count(*)::int AS n FROM invoice`);
      expect(n).toBe(0);
      await app.close();

      await boot({ seller: null });
      const fin2 = await as('finance');
      const ok = await seedBillable(db, { periodEnd: inDays(2) });
      const res = await post(fin2.token, 'invoices', { subscriptionId: ok.subscriptionId, mode: 'next' });
      expect([res.status, res.body.code]).toEqual([422, 'seller_not_configured']);
    });
  });

  describe('GET invoices', () => {
    it('filters by client, status and overdue, and pages with a cursor', async () => {
      await boot();
      const fin = await as('finance');
      const subs = [];
      for (let i = 0; i < 5; i++) subs.push(await seedBillable(db, { periodEnd: inDays(10 + i) }));
      const overdue = await seedIssuedInvoice(db, { subscriptionId: subs[0].subscriptionId, totalMinor: 100, dueDate: '2020-01-01' });
      const notDue = await seedIssuedInvoice(db, { subscriptionId: subs[1].subscriptionId, totalMinor: 200, dueDate: '2999-01-01' });
      const paid = await seedIssuedInvoice(db, { subscriptionId: subs[2].subscriptionId, totalMinor: 300, dueDate: '2020-01-01', status: 'paid' });
      await seedIssuedInvoice(db, { subscriptionId: subs[3].subscriptionId, totalMinor: 400, status: 'void' });
      await seedIssuedInvoice(db, { subscriptionId: subs[4].subscriptionId, totalMinor: 500 });
      await seedPayment(db, { clientId: subs[1].clientId, invoiceId: notDue.invoiceId, amountMinor: 50 });
      const get = (query: string) => http().get(`/admin/v1/invoices${query}`).set('Authorization', `Bearer ${fin.token}`);

      const all = await get('?limit=100');
      expect(all.status).toBe(200);
      expect(all.body.items).toHaveLength(5);

      const od = await get('?overdue=true');
      expect(od.body.items.map((i: { id: string }) => i.id)).toEqual([overdue.invoiceId]);
      expect(od.body.items[0]).toMatchObject({ overdue: true, status: 'issued', paidMinor: 0 });

      const pd = await get('?status=paid');
      expect(pd.body.items.map((i: { id: string }) => i.id)).toEqual([paid.invoiceId]);
      expect(pd.body.items[0].overdue).toBe(false);

      const voided = await get('?status=void');
      expect(voided.body.items).toHaveLength(1);

      const byClient = await get(`?clientId=${subs[1].clientId}`);
      expect(byClient.body.items).toHaveLength(1);
      expect(byClient.body.items[0]).toMatchObject({ id: notDue.invoiceId, paidMinor: 50, clientName: expect.stringMatching(/^Klijent /), productKey: expect.stringMatching(/^prod_/) });

      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page: request.Response = await get(`?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
        seen.push(...page.body.items.map((i: { id: string }) => i.id));
        cursor = page.body.nextCursor;
        pages++;
      } while (cursor && pages < 10);
      expect(pages).toBe(3);
      expect(new Set(seen).size).toBe(5);

      for (const bad of ['?status=other', '?overdue=false', '?sef=sent', '?clientId=x', '?cursor=zzz', '?limit=0']) {
        const res = await get(bad);
        expect([bad, res.status, res.body.code]).toEqual([bad, 400, 'validation_error']);
      }
    });

    it('sef=failed lists only invoices whose SEF delivery failed', async () => {
      await boot();
      const fin = await as('finance');
      const a = await seedBillable(db, { periodEnd: inDays(5) });
      const c = await seedBillable(db, { periodEnd: inDays(6) });
      const failed = await seedIssuedInvoice(db, { subscriptionId: a.subscriptionId, totalMinor: 1, sefStatus: 'failed' });
      await seedIssuedInvoice(db, { subscriptionId: c.subscriptionId, totalMinor: 1, sefStatus: 'sent' });
      const res = await http().get('/admin/v1/invoices?sef=failed').set('Authorization', `Bearer ${fin.token}`);
      expect(res.body.items.map((i: { id: string }) => i.id)).toEqual([failed.invoiceId]);
    });

    it('detail carries lines, allocations and notices; unknown id is 404', async () => {
      await boot();
      const fin = await as('finance');
      const b = await seedBillable(db, { periodEnd: inDays(5) });
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 1000 });
      const { paymentId } = await seedPayment(db, { clientId: b.clientId, invoiceId: inv.invoiceId, amountMinor: 400 });
      await db.execute(sql`INSERT INTO invoice_line (invoice_id, position, description, quantity, unit_price_minor, net_minor) VALUES (${inv.invoiceId}, 1, 'Stavka', 1, 1000, 1000)`);
      await db.execute(sql`INSERT INTO invoice_notice (invoice_id, kind, day, error) VALUES (${inv.invoiceId}, 'reminder', '2026-01-02', 'email_not_configured')`);
      const res = await http().get(`/admin/v1/invoices/${inv.invoiceId}`).set('Authorization', `Bearer ${fin.token}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: inv.invoiceId, paidMinor: 400, number: inv.number });
      expect(res.body.lines).toEqual([{ position: 1, description: 'Stavka', quantity: 1, unitPriceMinor: 1000, netMinor: 1000 }]);
      expect(res.body.allocations).toEqual([{ paymentId, amountMinor: 400, receivedOn: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), paymentStatus: 'posted' }]);
      expect(res.body.notices).toEqual([{ kind: 'reminder', day: '2026-01-02', error: 'email_not_configured', createdAt: expect.any(String) }]);
      const missing = await http().get(`/admin/v1/invoices/${UNKNOWN}`).set('Authorization', `Bearer ${fin.token}`);
      expect([missing.status, missing.body.code]).toEqual([404, 'invoice_not_found']);
      const bad = await http().get('/admin/v1/invoices/not-a-uuid').set('Authorization', `Bearer ${fin.token}`);
      expect([bad.status, bad.body.code]).toEqual([404, 'invoice_not_found']);
    });
  });

  describe('POST invoices/:id/void', () => {
    async function seeded(opts: { sef?: 'not_applicable' | 'pending' | 'sent' | 'failed' } = {}) {
      const b = await seedBillable(db, { periodEnd: inDays(5) });
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 1000, sefStatus: opts.sef });
      return { b, inv };
    }
    const voidBody = async (fin: { op: { totpSecret: string }; token: string }, id: string, body: object) =>
      post(fin.token, `invoices/${id}/void`, body).set('X-TOTP', await totpFor(fin.op.totpSecret));
    const voidIt = (fin: { op: { totpSecret: string }; token: string }, id: string) => voidBody(fin, id, { reason: 'Pogresno izdata' });

    it('voids an issued invoice once, audited with before and after', async () => {
      await boot();
      const fin = await as('finance');
      const { inv } = await seeded({ sef: 'failed' });
      const res = await voidIt(fin, inv.invoiceId);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: inv.invoiceId, status: 'void', voidReason: 'Pogresno izdata' });
      expect(res.body.voidedAt).toEqual(expect.any(String));
      const audits = await db.select().from(schema.auditEvent);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ action: 'invoice.void', actorId: fin.op.id, entityId: inv.invoiceId, before: { status: 'issued' }, after: { status: 'void', reason: 'Pogresno izdata' } });
      const again = await voidIt(fin, inv.invoiceId);
      expect([again.status, again.body.code]).toEqual([409, 'invoice_locked']);
    });

    it('is locked once SEF has the invoice, once money is allocated, and once paid', async () => {
      await boot();
      const fin = await as('finance');
      const sent = (await seeded({ sef: 'sent' })).inv;
      const allocated = await seeded();
      await seedPayment(db, { clientId: allocated.b.clientId, invoiceId: allocated.inv.invoiceId, amountMinor: 10 });
      const paid = await seedBillable(db, { periodEnd: inDays(5) });
      const paidInv = await seedIssuedInvoice(db, { subscriptionId: paid.subscriptionId, totalMinor: 5, status: 'paid' });
      for (const id of [sent.invoiceId, allocated.inv.invoiceId, paidInv.invoiceId]) {
        const res = await voidIt(fin, id);
        expect([id, res.status, res.body.code]).toEqual([id, 409, 'invoice_locked']);
      }
      const rows = await q<{ status: string }>(sql`SELECT status FROM invoice WHERE status = 'void'`);
      expect(rows).toHaveLength(0);
    });

    it('I2: is locked while SEF may hold the invoice (sending, or failed with an unknown outcome) but not after a plain failure', async () => {
      await boot();
      const fin = await as('finance');
      const sending = (await seeded()).inv;
      await db.execute(sql`UPDATE invoice SET sef_status = 'sending' WHERE id = ${sending.invoiceId}`);
      const unknown = (await seeded()).inv;
      await db.execute(sql`UPDATE invoice SET sef_status = 'failed', sef_error = 'outcome_unknown' WHERE id = ${unknown.invoiceId}`);
      for (const id of [sending.invoiceId, unknown.invoiceId]) {
        const res = await voidIt(fin, id);
        expect([id, res.status, res.body.code]).toEqual([id, 409, 'invoice_locked']);
      }
      expect(await q(sql`SELECT 1 FROM invoice WHERE status = 'void'`)).toHaveLength(0);
      const plain = (await seeded()).inv;
      await db.execute(sql`UPDATE invoice SET sef_status = 'failed', sef_error = 'rejected by SEF' WHERE id = ${plain.invoiceId}`);
      expect((await voidIt(fin, plain.invoiceId)).status).toBe(200);
    });

    it('an allocation of a reversed payment does not lock the invoice', async () => {
      await boot();
      const fin = await as('finance');
      const { b, inv } = await seeded();
      const { paymentId } = await seedPayment(db, { clientId: b.clientId, invoiceId: inv.invoiceId, amountMinor: 10 });
      await db.execute(sql`UPDATE payment SET status = 'reversed', reversed_at = now() WHERE id = ${paymentId}`);
      const res = await voidIt(fin, inv.invoiceId);
      expect(res.status).toBe(200);
    });

    it('needs a fresh TOTP, a reason and an existing invoice', async () => {
      await boot();
      const fin = await as('finance');
      const { inv } = await seeded();
      const noTotp = await post(fin.token, `invoices/${inv.invoiceId}/void`, { reason: 'x' });
      expect([noTotp.status, noTotp.body.code]).toEqual([401, 'totp_required']);
      for (const body of [{}, { reason: '' }, { reason: 'a'.repeat(501) }, { reason: 5 }]) {
        const res = await voidBody(fin, inv.invoiceId, body);
        expect([res.status, res.body.code]).toEqual([422, 'validation_error']);
      }
      const missing = await voidIt(fin, UNKNOWN);
      expect([missing.status, missing.body.code]).toEqual([404, 'invoice_not_found']);
      const [row] = await q<{ status: string }>(sql`SELECT status FROM invoice WHERE id = ${inv.invoiceId}`);
      expect(row.status).toBe('issued');
    });
  });

  describe('permissions (Review Focus 7)', () => {
    it('sales, support and readonly cannot issue or void; readonly can list', async () => {
      await boot();
      const b = await seedBillable(db, { periodEnd: inDays(5) });
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 1000 });
      const other = await seedBillable(db, { periodEnd: inDays(5) });
      for (const role of ['sales', 'support', 'readonly']) {
        const { op, token } = await as(role);
        const create = await post(token, 'invoices', { subscriptionId: other.subscriptionId, mode: 'next' });
        expect([role, create.status]).toEqual([role, 403]);
        const voided = await post(token, `invoices/${inv.invoiceId}/void`, { reason: 'x' }).set('X-TOTP', await totpFor(op.totpSecret));
        expect([role, voided.status]).toEqual([role, 403]);
        const list = await http().get('/admin/v1/invoices').set('Authorization', `Bearer ${token}`);
        expect([role, list.status, list.body.items.length]).toEqual([role, 200, 1]);
      }
      const rows = await q<{ n: number; status: string }>(sql`SELECT count(*)::int AS n, min(status) AS status FROM invoice`);
      expect(rows[0]).toEqual({ n: 1, status: 'issued' });
    });
  });
});
