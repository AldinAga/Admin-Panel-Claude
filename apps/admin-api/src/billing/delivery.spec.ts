import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { DomainError } from '../common/errors';
import { Db, withTransaction } from '../db/database.module';
import { resetDb, setupTestDb } from '../../test/db-harness';
import { seedBillable, seedIssuedInvoice } from '../../test/billing-fixtures';
import { seedOperator } from '../../test/app-harness';
import { ProviderError } from './billing-state';
import { claimDeliveries, deliverClaims, failStaleSending, retryDelivery } from './delivery';
import { providersFrom, Providers } from './providers/providers';
import { parseBillingConfig } from '../config';

type Row = {
  sef_status: string;
  sef_id: string | null;
  sef_error: string | null;
  pdf_status: string;
  pdf_ref: string | null;
  pdf_error: string | null;
  email_status: string;
  email_error: string | null;
}

describe('invoice delivery (claim, send, record)', () => {
  let pool: Pool;
  let db: Db;

  beforeAll(async () => {
    Logger.overrideLogger(false);
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  // An invoice whose three channels are all waiting.
  async function seed(opts: { sef?: 'pending' | 'not_applicable'; email?: 'pending' | 'not_applicable'; status?: 'issued' | 'void'; clientEmail?: string | null } = {}) {
    const b = await seedBillable(db, opts.clientEmail === undefined ? {} : { email: opts.clientEmail });
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 120_000, sefStatus: opts.sef ?? 'pending', status: opts.status });
    await db.execute(sql`UPDATE invoice SET email_status = ${opts.email ?? 'pending'} WHERE id = ${inv.invoiceId}`);
    return inv.invoiceId;
  }
  const row = async (id: string) =>
    (await db.execute<Row>(sql`SELECT sef_status, sef_id, sef_error, pdf_status, pdf_ref, pdf_error, email_status, email_error FROM invoice WHERE id = ${id}`)).rows[0];

  const cycle = async (providers: Providers) => {
    const claims = await withTransaction(db, async (tx) => {
      await failStaleSending(tx);
      return claimDeliveries(tx, 10);
    });
    return { claims, recorded: await deliverClaims(db, claims, providers) };
  };

  function fakeProviders() {
    const calls = { sef: 0, pdf: 0, mail: 0 };
    const providers: Providers = {
      sef: { send: async (i) => { calls.sef++; return { sefId: `sef-${i.number}` }; } },
      pdf: { render: async (i) => { calls.pdf++; return { ref: `pdf-${i.number}` }; } },
      mailer: { send: async () => { calls.mail++; } },
    };
    return { providers, calls };
  }
  const noop = () => providersFrom(parseBillingConfig({}));

  it('a working provider set sends to SEF, renders the PDF, then claims and sends the email', async () => {
    const { providers, calls } = fakeProviders();
    const id = await seed();
    const first = await cycle(providers);
    expect(first.claims.map((c) => c.channel).sort()).toEqual(['pdf', 'sef']);
    let r = await row(id);
    expect(r).toMatchObject({ sef_status: 'sent', sef_id: expect.stringMatching(/^sef-9999-/), pdf_status: 'ready', pdf_ref: expect.stringMatching(/^pdf-9999-/), email_status: 'pending' });
    // The email waits for the PDF: it was still pending when this run claimed.
    expect(calls.mail).toBe(0);
    const second = await cycle(providers);
    expect(second.claims.map((c) => c.channel)).toEqual(['email']);
    r = await row(id);
    expect(r.email_status).toBe('sent');
    expect(calls).toEqual({ sef: 1, pdf: 1, mail: 1 });
    const audits = await db.execute<{ action: string; before: { status: string }; after: { status: string } }>(
      sql`SELECT action, before, after FROM audit_event WHERE entity_id = ${id} ORDER BY seq`,
    );
    expect(audits.rows.map((a) => a.action).sort()).toEqual(['invoice.email', 'invoice.pdf', 'invoice.sef']);
    expect(audits.rows[0]).toMatchObject({ before: { status: 'sending' }, after: { status: expect.stringMatching(/sent|ready/) } });
  });

  it('F5: an invoice voided while its email is in flight is flagged sent_after_void and audited', async () => {
    const id = await seed({ sef: 'not_applicable' });
    await db.execute(sql`UPDATE invoice SET pdf_status = 'ready', pdf_ref = 'p' WHERE id = ${id}`);
    const providers: Providers = {
      sef: { send: async () => ({ sefId: 'x' }) },
      pdf: { render: async () => ({ ref: 'p' }) },
      mailer: { send: async () => { await db.execute(sql`UPDATE invoice SET status = 'void', voided_at = now(), void_reason = 'r' WHERE id = ${id}`); } },
    };
    await cycle(providers);
    expect(await row(id)).toMatchObject({ email_status: 'sent', email_error: 'sent_after_void' });
    const { rows } = await db.execute<{ action: string }>(sql`SELECT action FROM audit_event WHERE entity_id = ${id} AND action = 'invoice.email_sent_after_void'`);
    expect(rows).toHaveLength(1);
  });

  it('Noop providers: nothing is ever reported as sent', async () => {
    const ids = [await seed(), await seed(), await seed()];
    const hasEmailLess = await seed({ sef: 'not_applicable', email: 'not_applicable' });
    await cycle(noop());
    await cycle(noop());
    await cycle(noop());
    for (const id of ids) {
      expect(await row(id)).toMatchObject({
        sef_status: 'failed',
        sef_error: 'sef_not_configured',
        pdf_status: 'failed',
        pdf_error: 'pdf_not_configured',
        email_status: 'failed',
        email_error: 'pdf_unavailable',
      });
    }
    expect(await row(hasEmailLess)).toMatchObject({ sef_status: 'not_applicable', pdf_status: 'failed', email_status: 'not_applicable' });
    const { rows } = await db.execute<{ bad: number; seen: number }>(
      sql`SELECT count(*) FILTER (WHERE sef_status = 'sent' OR pdf_status = 'ready' OR email_status = 'sent')::int AS bad, count(*)::int AS seen FROM invoice`,
    );
    expect(rows[0].seen).toBeGreaterThanOrEqual(3);
    expect(rows[0].bad).toBe(0);
  });

  it('stores a provider error code, never the raw message of an unknown error', async () => {
    const id = await seed({ email: 'not_applicable' });
    const providers: Providers = {
      sef: { send: async () => { throw new Error('secret token xyz'); } },
      pdf: { render: async () => { throw new ProviderError('pdf_not_configured'); } },
      mailer: { send: async () => undefined },
    };
    await cycle(providers);
    // A plain error on SEF may have come after SEF took the request, so it is unknown and needs the duplicate confirmation.
    expect(await row(id)).toMatchObject({ sef_status: 'failed', sef_error: 'outcome_unknown', pdf_error: 'pdf_not_configured' });
    const { rows } = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM audit_event WHERE after::text LIKE '%xyz%' OR before::text LIKE '%xyz%'`);
    expect(rows[0].n).toBe(0);
  });

  it('a claim recorded with the wrong stamp (a stale worker) changes nothing', async () => {
    const id = await seed({ email: 'not_applicable' });
    const claims = await withTransaction(db, (tx) => claimDeliveries(tx, 10));
    expect(claims.map((c) => c.channel).sort()).toEqual(['pdf', 'sef']);
    // Another run took over: the stamps in the table are no longer the ones this worker holds.
    await db.execute(sql`UPDATE invoice SET sef_claimed_at = sef_claimed_at + interval '1 second', pdf_claimed_at = pdf_claimed_at + interval '1 second' WHERE id = ${id}`);
    const { providers } = fakeProviders();
    expect(await deliverClaims(db, claims, providers)).toBe(0);
    expect(await row(id)).toMatchObject({ sef_status: 'sending', sef_id: null, pdf_status: 'sending', pdf_ref: null });
    const audits = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM audit_event`);
    expect(audits.rows[0].n).toBe(0);
  });

  it('a row stuck in sending for 16 minutes fails as outcome_unknown and is never sent again', async () => {
    const id = await seed({ email: 'not_applicable' });
    const young = await seed({ email: 'not_applicable' });
    await db.execute(sql`UPDATE invoice SET sef_status = 'sending', sef_claimed_at = now() - interval '16 minutes', pdf_status = 'ready', pdf_ref = 'x' WHERE id = ${id}`);
    await db.execute(sql`UPDATE invoice SET sef_status = 'sending', sef_claimed_at = now() - interval '5 minutes', pdf_status = 'ready', pdf_ref = 'x' WHERE id = ${young}`);
    const { providers, calls } = fakeProviders();
    for (let i = 0; i < 3; i++) await cycle(providers);
    expect(calls.sef).toBe(0);
    expect(await row(id)).toMatchObject({ sef_status: 'failed', sef_error: 'outcome_unknown' });
    expect(await row(young)).toMatchObject({ sef_status: 'sending', sef_error: null });
    const audit = await db.execute<{ action: string; before: { status: string }; after: { status: string; error: string } }>(
      sql`SELECT action, before, after FROM audit_event WHERE entity_id = ${id}`,
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({ action: 'invoice.sef', before: { status: 'sending' }, after: { status: 'failed', error: 'outcome_unknown' } });
  });

  it('never claims a void invoice', async () => {
    await seed({ status: 'void' });
    const ok = await seed();
    const claims = await withTransaction(db, (tx) => claimDeliveries(tx, 10));
    expect(claims.length).toBeGreaterThanOrEqual(2);
    expect(new Set(claims.map((c) => c.invoiceId))).toEqual(new Set([ok]));
  });

  it('two concurrent claimers never take the same row', async () => {
    for (let i = 0; i < 4; i++) await seed({ email: 'not_applicable' });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let aHasClaimed!: () => void;
    const aDone = new Promise<void>((r) => (aHasClaimed = r));
    const a = withTransaction(db, async (tx) => {
      const claims = await claimDeliveries(tx, 2);
      aHasClaimed();
      await gate;
      return claims;
    });
    await aDone;
    const b = await withTransaction(db, (tx) => claimDeliveries(tx, 10));
    release();
    const aClaims = await a;
    const key = (c: { invoiceId: string; channel: string }) => `${c.invoiceId}/${c.channel}`;
    expect(aClaims.length).toBe(4);
    expect(b.length).toBe(4);
    expect(new Set([...aClaims, ...b].map(key)).size).toBe(8);
  });

  describe('retryDelivery', () => {
    it('moves a failed channel back to pending, clears its error and audits it', async () => {
      const op = await seedOperator(db, { email: 'fin@example.rs', roles: ['finance'] });
      const id = await seed({ email: 'not_applicable' });
      await cycle(noop());
      expect((await row(id)).sef_status).toBe('failed');
      await retryDelivery(db, id, 'sef', { id: op.id, ip: '10.0.0.1' });
      expect(await row(id)).toMatchObject({ sef_status: 'pending', sef_error: null, pdf_status: 'failed' });
      const audit = await db.execute<{ actor_id: string; before: unknown; after: unknown }>(
        sql`SELECT actor_id, before, after FROM audit_event WHERE action = 'invoice.delivery_retry' AND entity_id = ${id}`,
      );
      expect(audit.rows).toHaveLength(1);
      expect(audit.rows[0]).toMatchObject({ actor_id: op.id, before: { channel: 'sef', status: 'failed' }, after: { channel: 'sef', status: 'pending' } });
    });

    it('answers not_failed for a channel that is not failed, 404 for an unknown invoice, 400 for a bad channel', async () => {
      const op = await seedOperator(db, { email: 'fin@example.rs', roles: ['finance'] });
      const id = await seed();
      const actor = { id: op.id, ip: '10.0.0.1' };
      await expect(retryDelivery(db, id, 'sef', actor)).rejects.toMatchObject({ code: 'not_failed', status: 409 });
      await expect(retryDelivery(db, '00000000-0000-0000-0000-000000000001', 'sef', actor)).rejects.toMatchObject({ code: 'invoice_not_found', status: 404 });
      await expect(retryDelivery(db, id, 'fax' as never, actor)).rejects.toBeInstanceOf(DomainError);
      await expect(retryDelivery(db, id, 'fax' as never, actor)).rejects.toMatchObject({ code: 'validation_error', status: 400 });
      expect(await row(id)).toMatchObject({ sef_status: 'pending' });
    });

    it('retrying an outcome_unknown SEF failure needs confirmDuplicateRisk, and the audit records it', async () => {
      const op = await seedOperator(db, { email: 'fin@example.rs', roles: ['finance'] });
      const id = await seed();
      await db.execute(sql`UPDATE invoice SET sef_status = 'failed', sef_error = 'outcome_unknown' WHERE id = ${id}`);
      const actor = { id: op.id, ip: '10.0.0.1' };
      await expect(retryDelivery(db, id, 'sef', actor)).rejects.toMatchObject({ code: 'confirm_required', status: 409 });
      await expect(retryDelivery(db, id, 'sef', actor, false)).rejects.toMatchObject({ code: 'confirm_required', status: 409 });
      expect(await row(id)).toMatchObject({ sef_status: 'failed', sef_error: 'outcome_unknown' });
      const none = await db.execute(sql`SELECT 1 FROM audit_event WHERE action = 'invoice.delivery_retry' AND entity_id = ${id}`);
      expect(none.rows).toHaveLength(0);

      await retryDelivery(db, id, 'sef', actor, true);
      expect(await row(id)).toMatchObject({ sef_status: 'pending', sef_error: null });
      const audit = await db.execute<{ after: unknown }>(sql`SELECT after FROM audit_event WHERE action = 'invoice.delivery_retry' AND entity_id = ${id}`);
      expect(audit.rows[0].after).toMatchObject({ channel: 'sef', status: 'pending', confirmDuplicateRisk: true });
    });

    it('other failures retry without confirmation; a confirm flag that is not a boolean is a 400', async () => {
      const op = await seedOperator(db, { email: 'fin@example.rs', roles: ['finance'] });
      const id = await seed();
      await db.execute(sql`UPDATE invoice SET sef_status = 'failed', sef_error = 'sef_not_configured', pdf_status = 'failed', pdf_error = 'outcome_unknown' WHERE id = ${id}`);
      const actor = { id: op.id, ip: '10.0.0.1' };
      await expect(retryDelivery(db, id, 'sef', actor, 'yes' as never)).rejects.toMatchObject({ code: 'validation_error', status: 400 });
      await retryDelivery(db, id, 'sef', actor);
      await retryDelivery(db, id, 'pdf', actor); // only SEF can hold a duplicate
      expect(await row(id)).toMatchObject({ sef_status: 'pending', pdf_status: 'pending' });
      const audit = await db.execute<{ after: Record<string, unknown> }>(sql`SELECT after FROM audit_event WHERE action = 'invoice.delivery_retry' AND entity_id = ${id}`);
      for (const a of audit.rows) expect(a.after).not.toHaveProperty('confirmDuplicateRisk');
    });

    it('a void invoice cannot be retried and stays failed', async () => {
      const op = await seedOperator(db, { email: 'fin@example.rs', roles: ['finance'] });
      const id = await seed({ status: 'void' });
      await db.execute(sql`UPDATE invoice SET sef_status = 'failed', sef_error = 'sef_not_configured' WHERE id = ${id}`);
      await expect(retryDelivery(db, id, 'sef', { id: op.id, ip: '10.0.0.1' })).rejects.toMatchObject({ code: 'invoice_void', status: 409 });
      expect(await row(id)).toMatchObject({ sef_status: 'failed' });
    });
  });

  it('a client whose e-mail was removed fails the email channel as no_recipient, not email_not_configured', async () => {
    const { providers, calls } = fakeProviders();
    const id = await seed({ sef: 'not_applicable', clientEmail: null });
    await cycle(providers);
    await cycle(providers);
    expect(await row(id)).toMatchObject({ email_status: 'failed', email_error: 'no_recipient' });
    expect(calls.mail).toBe(0);
  });
});
