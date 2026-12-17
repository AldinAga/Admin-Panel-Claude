import { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { BILLING_PROVIDERS } from '../src/billing/billing-tokens';
import type { Providers } from '../src/billing/providers/providers';
import { Billable, seedBillable, seedIssuedInvoice } from './billing-fixtures';

const DAY = 86_400_000;
const GHOST = '00000000-0000-4000-8000-0000000000aa';

// B11 (owner decision): once SEF has an invoice, or money was allocated to it, the correction is a credit note.
describe('credit notes (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  const http = () => request(app.getHttpServer());
  type Who = { op: Awaited<ReturnType<typeof seedOperator>>; token: string };
  let fin: Who;

  beforeEach(async () => {
    ({ app, db } = await createTestApp());
    // Listen once up front: supertest starts an ephemeral server per request when none listens, and two concurrent
    // first requests race on server.address() (TypeError: reading 'address').
    await app.listen(0);
    fin = await who('finance');
  });
  afterEach(async () => {
    await db.execute(sql`DROP TRIGGER IF EXISTS p4_fail_credit_note ON credit_note`);
    await db.execute(sql`DROP FUNCTION IF EXISTS p4_fail_credit_note()`);
    await app.close();
  });

  async function who(role: string, email = `${role}@example.rs`): Promise<Who> {
    const op = await seedOperator(db, { email, roles: [role] });
    return { op, token: await loginToken(app, op) };
  }
  const q = async <T extends Record<string, unknown>>(query: ReturnType<typeof sql>) => (await db.execute<T>(query)).rows;
  const n = async (query: ReturnType<typeof sql>) => Number((await q<{ n: string }>(query))[0].n);
  const rowsOf = (table: string) => n(sql`SELECT count(*) AS n FROM ${sql.raw(table)}`);
  const counter = async () => n(sql`SELECT coalesce(max(last), 0) AS n FROM credit_note_number_counter`);

  async function credit(w: Who, invoiceId: string, body: object = { amountMinor: 100, reason: 'Greska u obracunu' }) {
    return http()
      .post(`/admin/v1/invoices/${invoiceId}/credit-notes`)
      .set('Authorization', `Bearer ${w.token}`)
      .set('X-TOTP', await totpFor(w.op.totpSecret))
      .send(body);
  }
  const invoice = async (id: string) => (await http().get(`/admin/v1/invoices/${id}`).set('Authorization', `Bearer ${fin.token}`).expect(200)).body;
  const status = async (id: string) => (await q<{ status: string }>(sql`SELECT status FROM invoice WHERE id = ${id}`))[0].status;
  const seed = async (totalMinor: number, extra: { sefStatus?: 'not_applicable' | 'pending' | 'sending' | 'sent' | 'failed'; status?: 'void'; currency?: 'EUR' } = {}) => {
    const b = await seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor, ...extra });
    return { b, inv };
  };
  const today = async () => (await q<{ d: string }>(sql`SELECT (now() AT TIME ZONE 'Europe/Belgrade')::date::text AS d`))[0].d;
  async function pay(b: Billable, amountMinor: number, invoiceId: string, allocated = amountMinor) {
    const res = await http()
      .post('/admin/v1/payments')
      .set('Authorization', `Bearer ${fin.token}`)
      .send({ clientId: b.clientId, amountMinor, currency: 'RSD', receivedOn: await today(), allocations: [{ invoiceId, amountMinor: allocated }] });
    return res;
  }
  const paymentCredit = async (id: string) => (await http().get(`/admin/v1/payments/${id}`).set('Authorization', `Bearer ${fin.token}`).expect(200)).body.creditMinor;

  it('a partial credit gets the next K number, reduces the open amount, is audited, and the invoice stays issued', async () => {
    const { inv } = await seed(1000);
    const res = await credit(fin, inv.invoiceId, { amountMinor: 400, reason: 'Popust po reklamaciji' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ invoiceId: inv.invoiceId, invoiceNumber: inv.number, amountMinor: 400, currency: 'RSD', reason: 'Popust po reklamaciji', sefStatus: 'not_applicable' });
    expect(res.body.number).toMatch(/^\d{4}-K00001$/);
    expect(res.body.createdBy).toBe(fin.op.id);

    const d = await invoice(inv.invoiceId);
    expect(d).toMatchObject({ status: 'issued', creditedMinor: 400, totalMinor: 1000 });
    expect(d.creditNotes).toHaveLength(1);
    expect(d.creditNotes[0]).toMatchObject({ id: res.body.id, amountMinor: 400 });
    const audits = await q<{ actor_id: string; entity_id: string; after: Record<string, unknown> }>(sql`SELECT actor_id, entity_id, after FROM audit_event WHERE action = 'credit_note.issue'`);
    expect(audits).toHaveLength(1);
    expect(audits[0].actor_id).toBe(fin.op.id);
    expect(audits[0].after).toMatchObject({ number: res.body.number, invoiceId: inv.invoiceId, amountMinor: 400 });
  });

  it('a full credit of an unpaid invoice closes it as credited', async () => {
    const { inv } = await seed(1000);
    expect((await credit(fin, inv.invoiceId, { amountMinor: 1000, reason: 'Storno po SEF-u' })).status).toBe(201);
    expect(await status(inv.invoiceId)).toBe('credited');
    expect(await invoice(inv.invoiceId)).toMatchObject({ status: 'credited', creditedMinor: 1000, paidMinor: 0, overdue: false });
  });

  it('the cap: never more than the remaining creditable amount, refusals change nothing', async () => {
    const { inv } = await seed(1000);
    expect((await credit(fin, inv.invoiceId, { amountMinor: 600, reason: 'a' })).status).toBe(201);
    const before = [await rowsOf('credit_note'), await rowsOf('audit_event'), await counter()];
    const over = await credit(fin, inv.invoiceId, { amountMinor: 401, reason: 'a' });
    expect([over.status, over.body.code]).toEqual([409, 'over_credit']);
    expect([await rowsOf('credit_note'), await rowsOf('audit_event'), await counter()]).toEqual(before);
    expect((await credit(fin, inv.invoiceId, { amountMinor: 400, reason: 'a' })).status).toBe(201);
    const none = await credit(fin, inv.invoiceId, { amountMinor: 1, reason: 'a' });
    expect([none.status, none.body.code]).toEqual([409, 'over_credit']);
  });

  it('a credit on a paid invoice turns the money back into client credit that the F9 endpoint can allocate', async () => {
    const { b, inv } = await seed(1000);
    const paid = await pay(b, 1000, inv.invoiceId);
    expect(paid.status).toBe(201);
    expect(await status(inv.invoiceId)).toBe('paid');

    expect((await credit(fin, inv.invoiceId, { amountMinor: 300, reason: 'Delimicno odobrenje' })).status).toBe(201);
    expect(await invoice(inv.invoiceId)).toMatchObject({ status: 'paid', paidMinor: 700, creditedMinor: 300 });
    expect(await paymentCredit(paid.body.id)).toBe(300);

    const later = await seed(250);
    await db.execute(sql`UPDATE subscription SET client_id = ${b.clientId} WHERE id = (SELECT subscription_id FROM invoice WHERE id = ${later.inv.invoiceId})`);
    await db.execute(sql`UPDATE invoice SET client_id = ${b.clientId} WHERE id = ${later.inv.invoiceId}`);
    const alloc = await http().post(`/admin/v1/payments/${paid.body.id}/allocations`).set('Authorization', `Bearer ${fin.token}`).send({ invoiceId: later.inv.invoiceId, amountMinor: 250 });
    expect(alloc.status).toBe(201);
    expect(await status(later.inv.invoiceId)).toBe('paid');
    expect(await paymentCredit(paid.body.id)).toBe(50);
  });

  it('a full credit of a paid invoice closes it as credited, clears paid_at and frees the whole payment', async () => {
    const { b, inv } = await seed(1000);
    const paid = await pay(b, 1000, inv.invoiceId);
    expect((await credit(fin, inv.invoiceId, { amountMinor: 1000, reason: 'Pogresna faktura' })).status).toBe(201);
    const [row] = await q<{ status: string; paid_at: string | null }>(sql`SELECT status, paid_at FROM invoice WHERE id = ${inv.invoiceId}`);
    expect(row).toEqual({ status: 'credited', paid_at: null });
    expect(await rowsOf('payment_allocation')).toBe(0);
    expect(await paymentCredit(paid.body.id)).toBe(1000);
  });

  it('only the unpaid remainder is payable after a partial credit; paying it flips the invoice to paid and extends the period', async () => {
    const { b, inv } = await seed(1000);
    expect((await credit(fin, inv.invoiceId, { amountMinor: 400, reason: 'a' })).status).toBe(201);
    const [before] = await q<{ e: string }>(sql`SELECT current_period_end::text AS e FROM subscription WHERE id = ${b.subscriptionId}`);
    const over = await pay(b, 601, inv.invoiceId);
    expect([over.status, over.body.code]).toEqual([409, 'over_allocation']);
    expect(await status(inv.invoiceId)).toBe('issued');
    expect((await pay(b, 600, inv.invoiceId)).status).toBe(201);
    expect(await status(inv.invoiceId)).toBe('paid');
    const [after] = await q<{ e: string; moved: boolean }>(sql`
      SELECT current_period_end::text AS e, current_period_end = (SELECT period_end FROM invoice WHERE id = ${inv.invoiceId}) AS moved FROM subscription WHERE id = ${b.subscriptionId}`);
    expect(after.e).not.toBe(before.e);
    expect(after.moved).toBe(true);
  });

  it('a credit that completes what the client already paid flips the invoice to paid and extends the period', async () => {
    const { b, inv } = await seed(1000);
    expect((await pay(b, 600, inv.invoiceId)).status).toBe(201);
    expect(await status(inv.invoiceId)).toBe('issued');
    expect((await credit(fin, inv.invoiceId, { amountMinor: 400, reason: 'a' })).status).toBe(201);
    expect(await invoice(inv.invoiceId)).toMatchObject({ status: 'paid', paidMinor: 600, creditedMinor: 400 });
    const [s] = await q<{ moved: boolean }>(sql`SELECT current_period_end = (SELECT period_end FROM invoice WHERE id = ${inv.invoiceId}) AS moved FROM subscription WHERE id = ${b.subscriptionId}`);
    expect(s.moved).toBe(true);
  });

  it('void is refused once a credit note exists, even when SEF holds nothing', async () => {
    const { inv } = await seed(1000);
    expect((await credit(fin, inv.invoiceId, { amountMinor: 100, reason: 'a' })).status).toBe(201);
    const res = await http().post(`/admin/v1/invoices/${inv.invoiceId}/void`).set('Authorization', `Bearer ${fin.token}`).set('X-TOTP', await totpFor(fin.op.totpSecret)).send({ reason: 'x' });
    expect([res.status, res.body.code]).toEqual([409, 'invoice_locked']);
    expect(await status(inv.invoiceId)).toBe('issued');
  });

  it('SEF: with the Noop provider the credit note is recorded as failed, never as sent', async () => {
    const { inv } = await seed(1000, { sefStatus: 'sent' });
    const res = await credit(fin, inv.invoiceId, { amountMinor: 1000, reason: 'Storno poslate fakture' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ sefStatus: 'failed', sefError: 'sef_not_configured', sefId: null });
    const [row] = await q<{ sef_status: string; sef_error: string; sef_id: string | null }>(sql`SELECT sef_status, sef_error, sef_id FROM credit_note WHERE id = ${res.body.id}`);
    expect(row).toEqual({ sef_status: 'failed', sef_error: 'sef_not_configured', sef_id: null });
    expect(await status(inv.invoiceId)).toBe('credited');
    const sefAudit = await q(sql`SELECT 1 FROM audit_event WHERE action = 'credit_note.sef' AND entity_id = ${res.body.id}`);
    expect(sefAudit).toHaveLength(1);
  });

  it('two concurrent full credits of one invoice: exactly one wins, the other is over_credit', async () => {
    for (let round = 0; round < 3; round++) {
      const a = await who('finance', `fin-a-${round}@example.rs`);
      const c = await who('finance', `fin-c-${round}@example.rs`);
      const { inv } = await seed(1000);
      const res = await Promise.all([credit(a, inv.invoiceId, { amountMinor: 1000, reason: 'a' }), credit(c, inv.invoiceId, { amountMinor: 1000, reason: 'a' })]);
      expect(res.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(res.find((r) => r.status === 409)!.body.code).toBe('over_credit');
      expect(await n(sql`SELECT coalesce(sum(amount_minor), 0) AS n FROM credit_note WHERE invoice_id = ${inv.invoiceId}`)).toBe(1000);
    }
  });

  it('concurrent credits on different invoices get one contiguous run of numbers', async () => {
    const invs: Array<{ invoiceId: string }> = [];
    const ops: Who[] = [];
    for (let i = 0; i < 6; i++) {
      invs.push((await seed(1000)).inv);
      ops.push(await who('finance', `fin-par-${i}@example.rs`));
    }
    const res = await Promise.all(invs.map((inv, i) => credit(ops[i], inv.invoiceId, { amountMinor: 10, reason: 'a' })));
    expect(res.map((r) => r.status)).toEqual(Array(6).fill(201));
    const nums = res.map((r) => Number(r.body.number.split('-K')[1])).sort((x, y) => x - y);
    expect(nums).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await counter()).toBe(6);
  });

  it('a failure after the number was taken leaves no gap and no half-applied credit', async () => {
    const good1 = await seed(1000);
    const bad = await seed(1000);
    const good2 = await seed(1000);
    const first = await credit(fin, good1.inv.invoiceId);
    expect(first.status).toBe(201);
    await db.execute(
      sql.raw(`CREATE FUNCTION p4_fail_credit_note() RETURNS trigger LANGUAGE plpgsql AS $fn$
        BEGIN
          IF NEW.invoice_id = '${bad.inv.invoiceId}' THEN RAISE EXCEPTION 'forced failure'; END IF;
          RETURN NEW;
        END $fn$`),
    );
    await db.execute(sql.raw(`CREATE TRIGGER p4_fail_credit_note BEFORE INSERT ON credit_note FOR EACH ROW EXECUTE FUNCTION p4_fail_credit_note()`));
    const failed = await credit(fin, bad.inv.invoiceId);
    expect(failed.status).toBe(500);
    expect((await q<{ c: string }>(sql`SELECT credited_minor::text AS c FROM invoice WHERE id = ${bad.inv.invoiceId}`))[0].c).toBe('0');
    const second = await credit(fin, good2.inv.invoiceId);
    expect(second.status).toBe(201);
    expect([first.body.number, second.body.number].map((x: string) => x.split('-K')[1])).toEqual(['00001', '00002']);
    expect(await counter()).toBe(2);
  });

  it('needs invoice.write and a fresh TOTP; validates the body; refuses void, EUR and unknown invoices', async () => {
    const { inv } = await seed(1000);
    const noTotp = await http().post(`/admin/v1/invoices/${inv.invoiceId}/credit-notes`).set('Authorization', `Bearer ${fin.token}`).send({ amountMinor: 1, reason: 'a' });
    expect([noTotp.status, noTotp.body.code]).toEqual([401, 'totp_required']);
    for (const role of ['sales', 'support', 'readonly']) {
      const w = await who(role);
      expect([role, (await credit(w, inv.invoiceId, { amountMinor: 1, reason: 'a' })).status]).toEqual([role, 403]);
    }
    const bad: object[] = [{}, { reason: 'a' }, { amountMinor: 1 }, { amountMinor: 0, reason: 'a' }, { amountMinor: 1.5, reason: 'a' }, { amountMinor: '5', reason: 'a' }, { amountMinor: 1, reason: '' }, { amountMinor: 1, reason: 'a'.repeat(501) }, { amountMinor: 1, reason: 'a', x: 1 }];
    for (const body of bad) {
      const r = await credit(fin, inv.invoiceId, body);
      expect([JSON.stringify(body), r.status, r.body.code]).toEqual([JSON.stringify(body), 422, 'x' in body ? 'unknown_field' : 'validation_error']);
    }
    expect((await credit(fin, GHOST)).body.code).toBe('invoice_not_found');
    expect((await credit(fin, 'nope')).status).toBe(404);
    const voided = await seed(1000, { status: 'void' });
    const v = await credit(fin, voided.inv.invoiceId);
    expect([v.status, v.body.code]).toEqual([409, 'invoice_void']);
    const eur = await seed(1000, { currency: 'EUR' });
    const e = await credit(fin, eur.inv.invoiceId);
    expect([e.status, e.body.code]).toEqual([422, 'currency_unsupported']);
    expect(await rowsOf('credit_note')).toBe(0);
    expect(await counter()).toBe(0);
  });

  describe('review follow-ups', () => {
    const vatSeed = (extra: { sefStatus?: 'sent' | 'pending' | 'failed' | 'sending' } = {}) => seedVat(1200, 200, extra);
    async function seedVat(totalMinor: number, vatMinor: number, extra: { sefStatus?: 'sent' | 'pending' | 'failed' | 'sending' } = {}) {
      const b = await seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor, vatMinor, vatRateBp: vatMinor > 0 ? 2000 : 0, ...extra });
      return { b, inv };
    }
    const stubSef = () => {
      const sent: Array<Record<string, unknown>> = [];
      const sef = app.get<Providers>(BILLING_PROVIDERS).sef;
      sef.sendCreditNote = async (note) => {
        sent.push({ ...note });
        return { sefId: `sef-${sent.length}` };
      };
      return sent;
    };

    it('H1: a VAT payer credit note stores base, VAT and rate in proportion to the invoice, and SEF receives them', async () => {
      const sent = stubSef();
      const { inv } = await vatSeed({ sefStatus: 'sent' });
      const first = await credit(fin, inv.invoiceId, { amountMinor: 600, reason: 'Pola iznosa' });
      expect(first.status).toBe(201);
      expect(first.body).toMatchObject({ amountMinor: 600, netMinor: 500, vatMinor: 100, vatRateBp: 2000, sefStatus: 'sent' });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ number: first.body.number, amountMinor: 600, netMinor: 500, vatMinor: 100, vatRateBp: 2000, invoiceNumber: inv.number });
      const [row] = await q<{ net: string; vat: string; bp: number }>(sql`SELECT net_minor::text AS net, vat_minor::text AS vat, vat_rate_bp AS bp FROM credit_note WHERE id = ${first.body.id}`);
      expect(row).toEqual({ net: '500', vat: '100', bp: 2000 });
      // The credit that closes the invoice takes the VAT that is left, so the notes add up to the invoice.
      const second = await credit(fin, inv.invoiceId, { amountMinor: 600, reason: 'Ostatak' });
      expect(second.body).toMatchObject({ netMinor: 500, vatMinor: 100 });
      expect(await n(sql`SELECT sum(vat_minor) AS n FROM credit_note WHERE invoice_id = ${inv.invoiceId}`)).toBe(200);
      expect(await n(sql`SELECT sum(net_minor) AS n FROM credit_note WHERE invoice_id = ${inv.invoiceId}`)).toBe(1000);
    });

    it('H1: many small credits never carry more VAT than the invoice', async () => {
      const { inv } = await vatSeed();
      for (let i = 0; i < 12; i++) expect((await credit(fin, inv.invoiceId, { amountMinor: 100, reason: 'mali' })).status).toBe(201);
      expect(await n(sql`SELECT sum(vat_minor) AS n FROM credit_note WHERE invoice_id = ${inv.invoiceId}`)).toBe(200);
      expect(await status(inv.invoiceId)).toBe('credited');
    });

    it('H1: a non-payer invoice gives a credit note with VAT 0 and rate 0', async () => {
      const { inv } = await seed(1000);
      const res = await credit(fin, inv.invoiceId, { amountMinor: 400, reason: 'a' });
      expect(res.body).toMatchObject({ amountMinor: 400, netMinor: 400, vatMinor: 0, vatRateBp: 0 });
    });

    it('M1: a credit note cannot be deleted or renumbered or changed; only the SEF columns move', async () => {
      const { inv } = await seed(1000);
      const res = await credit(fin, inv.invoiceId, { amountMinor: 400, reason: 'a' });
      const id = res.body.id as string;
      await expect(db.execute(sql`DELETE FROM credit_note WHERE id = ${id}`)).rejects.toThrow();
      await expect(db.execute(sql`UPDATE credit_note SET number = '2099-K00001' WHERE id = ${id}`)).rejects.toThrow();
      await expect(db.execute(sql`UPDATE credit_note SET amount_minor = 1, net_minor = 1 WHERE id = ${id}`)).rejects.toThrow();
      await expect(db.execute(sql`UPDATE credit_note SET reason = 'x' WHERE id = ${id}`)).rejects.toThrow();
      await db.execute(sql`UPDATE credit_note SET sef_error = 'x' WHERE id = ${id}`);
      expect(await rowsOf('credit_note')).toBe(1);
      expect((await q<{ number: string }>(sql`SELECT number FROM credit_note WHERE id = ${id}`))[0].number).toBe(res.body.number);
    });

    it.each(['pending', 'sending', 'failed'] as const)('M5: an invoice whose SEF status is %s gets a not_applicable credit note and nothing is sent', async (sefStatus) => {
      const sent = stubSef();
      const { inv } = await seed(1000, { sefStatus });
      const res = await credit(fin, inv.invoiceId, { amountMinor: 400, reason: 'a' });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ sefStatus: 'not_applicable', sefError: null });
      expect(sent).toHaveLength(0);
      const [a] = await q<{ after: Record<string, unknown> }>(sql`SELECT after FROM audit_event WHERE action = 'credit_note.issue'`);
      expect(a.after.sefSkipped).toBe(`invoice sef_status ${sefStatus}`);
    });

    it('T6: a credit that spans two payments releases the newest first, reduces the older one, and the invoice stays paid', async () => {
      const { b, inv } = await seed(1000);
      const older = await pay(b, 600, inv.invoiceId);
      const newer = await pay(b, 400, inv.invoiceId);
      expect([older.status, newer.status]).toEqual([201, 201]);
      expect(await status(inv.invoiceId)).toBe('paid');
      expect((await credit(fin, inv.invoiceId, { amountMinor: 700, reason: 'Delimicno' })).status).toBe(201);
      expect(await paymentCredit(newer.body.id)).toBe(400);
      expect(await paymentCredit(older.body.id)).toBe(300);
      expect(await invoice(inv.invoiceId)).toMatchObject({ status: 'paid', paidMinor: 300, creditedMinor: 700 });
      expect(await n(sql`SELECT count(*) AS n FROM payment_allocation`)).toBe(1);
    });

    it('T6: credit, then reversal of the remaining payment reopens the invoice at the reduced amount', async () => {
      const { b, inv } = await seed(1000);
      const paid = await pay(b, 1000, inv.invoiceId);
      expect((await credit(fin, inv.invoiceId, { amountMinor: 300, reason: 'a' })).status).toBe(201);
      const rev = await http().post(`/admin/v1/payments/${paid.body.id}/reverse`).set('Authorization', `Bearer ${fin.token}`).set('X-TOTP', await totpFor(fin.op.totpSecret)).send({ reason: 'x' });
      expect(rev.status).toBe(200);
      expect(await invoice(inv.invoiceId)).toMatchObject({ status: 'issued', paidMinor: 0, creditedMinor: 300 });
    });

    it('L5: a credit note that completes a payment on a cancelled subscription writes subscription.extend_skipped', async () => {
      const b = await seedBillable(db, { status: 'cancelled', periodEnd: new Date(Date.now() + 2 * DAY) });
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 1000 });
      expect((await pay(b, 600, inv.invoiceId)).status).toBe(201);
      expect((await credit(fin, inv.invoiceId, { amountMinor: 400, reason: 'a' })).status).toBe(201);
      expect(await status(inv.invoiceId)).toBe('paid');
      expect(await n(sql`SELECT count(*) AS n FROM audit_event WHERE action = 'subscription.extend_skipped'`)).toBe(1);
    });

    it('L5: fully crediting a paid invoice says in the audit that the period was not rolled back', async () => {
      const { b, inv } = await seed(1000);
      await pay(b, 1000, inv.invoiceId);
      await credit(fin, inv.invoiceId, { amountMinor: 1000, reason: 'a' });
      const [a] = await q<{ after: Record<string, unknown> }>(sql`SELECT after FROM audit_event WHERE action = 'credit_note.issue'`);
      expect(a.after.note).toBe('period not rolled back');
    });

    it('L1: an upper-case client id on a payment with allocations is not a client_mismatch', async () => {
      const { b, inv } = await seed(1000);
      const res = await http()
        .post('/admin/v1/payments')
        .set('Authorization', `Bearer ${fin.token}`)
        .send({ clientId: b.clientId.toUpperCase(), amountMinor: 1000, currency: 'RSD', receivedOn: await today(), allocations: [{ invoiceId: inv.invoiceId, amountMinor: 1000 }] });
      expect(res.status).toBe(201);
    });
  });

  it('lists and reads credit notes (client.read), filtered by invoice', async () => {
    const a = await seed(1000);
    const b = await seed(1000);
    const c1 = await credit(fin, a.inv.invoiceId, { amountMinor: 10, reason: 'a' });
    await credit(fin, b.inv.invoiceId, { amountMinor: 20, reason: 'b' });
    const ro = await who('readonly');
    const all = await http().get('/admin/v1/credit-notes').set('Authorization', `Bearer ${ro.token}`);
    expect(all.status).toBe(200);
    expect(all.body.items).toHaveLength(2);
    const one = await http().get(`/admin/v1/credit-notes?invoiceId=${a.inv.invoiceId}`).set('Authorization', `Bearer ${ro.token}`);
    expect(one.body.items.map((i: { id: string }) => i.id)).toEqual([c1.body.id]);
    const got = await http().get(`/admin/v1/credit-notes/${c1.body.id}`).set('Authorization', `Bearer ${ro.token}`);
    expect(got.body).toMatchObject({ id: c1.body.id, number: c1.body.number, amountMinor: 10 });
    expect((await http().get(`/admin/v1/credit-notes/${GHOST}`).set('Authorization', `Bearer ${ro.token}`)).status).toBe(404);
    expect((await http().get('/admin/v1/credit-notes?invoiceId=bad').set('Authorization', `Bearer ${ro.token}`)).status).toBe(400);
  });
});
