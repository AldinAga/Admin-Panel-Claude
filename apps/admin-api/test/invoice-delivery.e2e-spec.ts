import { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { seedBillable, seedIssuedInvoice } from './billing-fixtures';

describe('POST invoices/:id/retry-delivery (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  const http = () => request(app.getHttpServer());

  beforeEach(async () => {
    ({ app, db } = await createTestApp());
  });
  afterEach(async () => {
    await app.close();
  });

  async function invoice(sef: 'pending' | 'failed', error = 'sef_not_configured') {
    const b = await seedBillable(db);
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000, sefStatus: sef });
    if (sef === 'failed') await db.execute(sql`UPDATE invoice SET sef_error = ${error} WHERE id = ${inv.invoiceId}`);
    return inv.invoiceId;
  }

  it('finance retries a failed SEF delivery: back to pending, audited, detail returned', async () => {
    const fin = await loginToken(app, await seedOperator(db, { email: 'fin@example.rs', roles: ['finance'] }));
    const id = await invoice('failed');
    const res = await http().post(`/admin/v1/invoices/${id}/retry-delivery`).set('Authorization', `Bearer ${fin}`).send({ channel: 'sef' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id, sefStatus: 'pending', sefError: null });
    const audit = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM audit_event WHERE action = 'invoice.delivery_retry' AND entity_id = ${id}`);
    expect(audit.rows[0].n).toBe(1);
  });

  it('outcome_unknown needs confirmDuplicateRisk: 409 confirm_required without it, 200 with it', async () => {
    const fin = await loginToken(app, await seedOperator(db, { email: 'fin@example.rs', roles: ['finance'] }));
    const id = await invoice('failed', 'outcome_unknown');
    const post = (body: object) => http().post(`/admin/v1/invoices/${id}/retry-delivery`).set('Authorization', `Bearer ${fin}`).send(body);
    const refused = await post({ channel: 'sef' });
    expect([refused.status, refused.body.code]).toEqual([409, 'confirm_required']);
    expect(refused.body.message).toMatch(/SEF/);
    const bad = await post({ channel: 'sef', confirmDuplicateRisk: 'true' });
    expect([bad.status, bad.body.code]).toEqual([400, 'validation_error']);
    const ok = await post({ channel: 'sef', confirmDuplicateRisk: true });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ id, sefStatus: 'pending', sefError: null });
  });

  it('answers 409 not_failed for a channel that is pending, 404 for an unknown invoice, 400 for a bad channel', async () => {
    const fin = await loginToken(app, await seedOperator(db, { email: 'fin@example.rs', roles: ['finance'] }));
    const id = await invoice('pending');
    const post = (path: string, body: object) => http().post(`/admin/v1/${path}`).set('Authorization', `Bearer ${fin}`).send(body);
    const pending = await post(`invoices/${id}/retry-delivery`, { channel: 'sef' });
    expect([pending.status, pending.body.code]).toEqual([409, 'not_failed']);
    const missing = await post('invoices/00000000-0000-0000-0000-000000000001/retry-delivery', { channel: 'sef' });
    expect([missing.status, missing.body.code]).toEqual([404, 'invoice_not_found']);
    for (const malformed of ['not-a-uuid', '123']) {
      const res = await post(`invoices/${malformed}/retry-delivery`, { channel: 'sef' });
      expect([malformed, res.status, res.body.code]).toEqual([malformed, 404, 'invoice_not_found']);
    }
    const bad = await post(`invoices/${id}/retry-delivery`, { channel: 'fax' });
    expect([bad.status, bad.body.code]).toEqual([400, 'validation_error']);
    const none = await post(`invoices/${id}/retry-delivery`, {});
    expect([none.status, none.body.code]).toEqual([400, 'validation_error']);
  });

  it('refuses support, sales and readonly while the invoice stays failed', async () => {
    const id = await invoice('failed');
    for (const role of ['support', 'sales', 'readonly']) {
      const token = await loginToken(app, await seedOperator(db, { email: `${role}@example.rs`, roles: [role] }));
      const res = await http().post(`/admin/v1/invoices/${id}/retry-delivery`).set('Authorization', `Bearer ${token}`).send({ channel: 'sef' });
      expect([role, res.status]).toEqual([role, 403]);
    }
    const { rows } = await db.execute<{ sef_status: string }>(sql`SELECT sef_status FROM invoice WHERE id = ${id}`);
    expect(rows[0].sef_status).toBe('failed');
  });
});
