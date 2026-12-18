import { Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { ProviderError } from '../../../admin-api/src/billing/billing-state';
import type { Providers } from '../../../admin-api/src/billing/providers/providers';
import type { CreditNoteForDelivery } from '../../../admin-api/src/billing/providers/sef-provider';
import type { Db } from '../../../admin-api/src/db/database.module';
import { seedBillable, seedIssuedInvoice } from '../../../admin-api/test/billing-fixtures';
import { resetDb, setupTestDb } from '../../../admin-api/test/db-harness';
import { Job, JOBS, runDueJobs } from '../jobs';
import { sweepCreditNoteDelivery } from './credit-note-delivery';

describe('credit-note-delivery job', () => {
  let pool: Pool;
  let db: Db;
  const ON = { BILLING_SEF_MODE: 'on' };
  let seq = 0;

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

  // One credit note on an invoice SEF already holds, in the given delivery state.
  async function seedNote(o: { status: 'pending' | 'sending' | 'failed'; attempts?: number; claimedAgo?: string; error?: string }): Promise<string> {
    const b = await seedBillable(db);
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000, sefStatus: 'sent' });
    const op = await pool.query(`INSERT INTO operator (email, display_name, password_hash) VALUES ('cn-job@example.rs', 'Job', 'x') ON CONFLICT (email) DO UPDATE SET display_name = 'Job' RETURNING id`);
    const { rows } = await pool.query(
      `INSERT INTO credit_note (number, invoice_id, client_id, reason, amount_minor, net_minor, vat_minor, vat_rate_bp, currency, sef_status, sef_attempts, sef_error, sef_claimed_at, created_by)
       SELECT $1, i.id, i.client_id, 'test', 1000, 1000, 0, 0, 'RSD', $2, $3, $4, CASE WHEN $5::interval IS NULL THEN NULL ELSE now() - $5::interval END, $6
       FROM invoice i WHERE i.id = $7 RETURNING id`,
      [`2026-K${String(++seq).padStart(5, '0')}`, o.status, o.attempts ?? 0, o.error ?? null, o.claimedAgo ?? null, op.rows[0].id, inv.invoiceId],
    );
    return rows[0].id;
  }
  const state = async (id: string) => (await pool.query('SELECT sef_status, sef_error, sef_id, sef_attempts FROM credit_note WHERE id = $1', [id])).rows[0];
  const ago = async (id: string, interval: string) => pool.query('UPDATE credit_note SET sef_claimed_at = now() - $2::interval WHERE id = $1', [id, interval]);

  const recorder = (reply: () => Promise<{ sefId: string }>) => {
    const calls: CreditNoteForDelivery[] = [];
    const providers: Providers = {
      sef: { send: async () => ({ sefId: 'x' }), sendCreditNote: async (n) => { calls.push(n); return reply(); } },
      pdf: { render: async () => ({ ref: 'x' }) },
      mailer: { send: async () => undefined },
    };
    return { calls, providers };
  };
  const run = (providers: Providers, env: NodeJS.ProcessEnv = ON) => {
    const job: Job = { name: 'credit-note-delivery', everyMs: 0, run: (tx, e) => sweepCreditNoteDelivery(tx, e, providers) };
    return runDueJobs(db, [job], new Map(), env);
  };

  it('claims a pending note the API never got to, and records it as sent', async () => {
    const id = await seedNote({ status: 'pending' });
    const { calls, providers } = recorder(async () => ({ sefId: 'S-1' }));
    await run(providers);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ id, vatRateBp: 0, amountMinor: 1000, currency: 'RSD' });
    expect(await state(id)).toEqual({ sef_status: 'sent', sef_error: null, sef_id: 'S-1', sef_attempts: 1 });
  });

  it('retries a failed note once its backoff has passed, with the same id as idempotency key, and clears the error', async () => {
    const id = await seedNote({ status: 'failed', attempts: 1, error: 'outcome_unknown', claimedAgo: '2 minutes' });
    const { calls, providers } = recorder(async () => ({ sefId: 'S-2' }));
    await run(providers);
    expect(calls.map((c) => c.id)).toEqual([id]);
    expect(await state(id)).toEqual({ sef_status: 'sent', sef_error: null, sef_id: 'S-2', sef_attempts: 2 });
    const { rows } = await pool.query("SELECT after FROM audit_event WHERE action = 'credit_note.sef' AND entity_id = $1", [id]);
    expect(rows[0].after).toEqual({ status: 'sent', attempt: 2 });
  });

  it('leaves a failed note alone while its backoff runs (60 s, then 120 s)', async () => {
    const first = await seedNote({ status: 'failed', attempts: 1, error: 'outcome_unknown', claimedAgo: '30 seconds' });
    const second = await seedNote({ status: 'failed', attempts: 2, error: 'outcome_unknown', claimedAgo: '90 seconds' });
    const { calls, providers } = recorder(async () => ({ sefId: 'x' }));
    await run(providers);
    expect(calls).toHaveLength(0);
    expect((await state(first)).sef_attempts).toBe(1);
    expect((await state(second)).sef_attempts).toBe(2);
    await ago(second, '130 seconds');
    await run(providers);
    expect(calls.map((c) => c.id)).toEqual([second]);
  });

  it('a note that keeps failing is tried 5 times in all and then left failed for an operator', async () => {
    const id = await seedNote({ status: 'pending' });
    const { calls, providers } = recorder(async () => { throw new ProviderError('outcome_unknown'); });
    for (let i = 0; i < 8; i++) {
      await run(providers);
      await ago(id, '2 hours'); // past any backoff
    }
    expect(calls).toHaveLength(5);
    expect(await state(id)).toEqual({ sef_status: 'failed', sef_error: 'outcome_unknown', sef_id: null, sef_attempts: 5 });
  });

  it('turns a note stuck in sending past 15 minutes into outcome_unknown, retries it, and leaves a fresh claim alone', async () => {
    const stuck = await seedNote({ status: 'sending', attempts: 1, claimedAgo: '20 minutes' });
    const fresh = await seedNote({ status: 'sending', attempts: 1, claimedAgo: '2 minutes' });
    const { calls, providers } = recorder(async () => ({ sefId: 'S-3' }));
    // Swept to failed in the job transaction, and retried in the same run because its backoff has long passed.
    const results = await run(providers);
    expect(results['credit-note-delivery']).toBe(2);
    expect(calls.map((c) => c.id)).toEqual([stuck]);
    expect(await state(stuck)).toMatchObject({ sef_status: 'sent', sef_attempts: 2 });
    expect(await state(fresh)).toMatchObject({ sef_status: 'sending', sef_attempts: 1 });
    const { rows } = await pool.query("SELECT after FROM audit_event WHERE action = 'credit_note.sef' AND entity_id = $1 ORDER BY seq", [stuck]);
    expect(rows.map((r) => r.after)).toEqual([{ status: 'failed', error: 'outcome_unknown' }, { status: 'sent', attempt: 2 }]);
  });

  it('a stuck note whose retries are used up stays failed as outcome_unknown', async () => {
    const id = await seedNote({ status: 'sending', attempts: 5, claimedAgo: '20 minutes' });
    const { calls, providers } = recorder(async () => ({ sefId: 'x' }));
    await run(providers);
    expect(calls).toHaveLength(0);
    expect(await state(id)).toMatchObject({ sef_status: 'failed', sef_error: 'outcome_unknown', sef_attempts: 5 });
  });

  it('a hanging provider ends the attempt as outcome_unknown within the timeout', async () => {
    const id = await seedNote({ status: 'pending' });
    const hang: Providers = { ...recorder(async () => ({ sefId: 'x' })).providers, sef: { send: async () => ({ sefId: 'x' }), sendCreditNote: () => new Promise(() => undefined) } };
    const job: Job = { name: 'credit-note-delivery', everyMs: 0, run: (tx, e) => sweepCreditNoteDelivery(tx, e, hang, 50) };
    await runDueJobs(db, [job], new Map(), ON);
    expect(await state(id)).toMatchObject({ sef_status: 'failed', sef_error: 'outcome_unknown', sef_attempts: 1 });
  });

  it('sends nothing and uses no attempt while SEF mode is off, or with the Noop adapter', async () => {
    const pending = await seedNote({ status: 'pending' });
    const failed = await seedNote({ status: 'failed', attempts: 1, error: 'sef_not_configured', claimedAgo: '2 hours' });
    const { calls, providers } = recorder(async () => ({ sefId: 'x' }));
    await run(providers, { BILLING_SEF_MODE: 'off' });
    await run(providers, {});
    await runDueJobs(db, [{ name: 'credit-note-delivery', everyMs: 0, run: sweepCreditNoteDelivery }], new Map(), ON); // default providers are Noop
    expect(calls).toHaveLength(0);
    expect(await state(pending)).toMatchObject({ sef_status: 'pending', sef_attempts: 0 });
    expect(await state(failed)).toMatchObject({ sef_status: 'failed', sef_error: 'sef_not_configured', sef_attempts: 1 });
  });

  it('is part of the shipped job list', () => {
    expect(JOBS.find((j) => j.name === 'credit-note-delivery')?.run).toBe(sweepCreditNoteDelivery);
  });
});
