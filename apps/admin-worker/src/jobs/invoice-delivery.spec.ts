import { Logger } from '@nestjs/common';
import { Pool } from 'pg';
import type { Providers } from '../../../admin-api/src/billing/providers/providers';
import type { Db } from '../../../admin-api/src/db/database.module';
import { seedBillable, seedIssuedInvoice } from '../../../admin-api/test/billing-fixtures';
import { resetDb, setupTestDb } from '../../../admin-api/test/db-harness';
import { Job, runDueJobs } from '../jobs';
import { sweepInvoiceDelivery } from './invoice-delivery';

describe('invoice-delivery job', () => {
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

  async function seedPending(n: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const b = await seedBillable(db);
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000, sefStatus: 'pending' });
      ids.push(inv.invoiceId);
    }
    return ids;
  }

  const jobWith = (providers: Providers): Job => ({ name: 'invoice-delivery', everyMs: 0, run: (tx, env) => sweepInvoiceDelivery(tx, env, providers) });
  const none: Providers = {
    sef: { send: async () => ({ sefId: 'x' }) },
    pdf: { render: async () => ({ ref: 'x' }) },
    mailer: { send: async () => undefined },
  };

  it('calls the providers only after the claim has committed', async () => {
    await seedPending(2);
    const seen: string[] = [];
    const providers: Providers = {
      ...none,
      sef: {
        send: async (inv) => {
          // A second connection sees only committed data.
          const { rows } = await pool.query('SELECT sef_status FROM invoice WHERE id = $1', [inv.id]);
          seen.push(rows[0].sef_status);
          return { sefId: 'S-1' };
        },
      },
    };
    const results = await runDueJobs(db, [jobWith(providers)], new Map(), process.env);
    expect(results['invoice-delivery']).toBeGreaterThanOrEqual(4);
    expect(seen).toEqual(['sending', 'sending']);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM invoice WHERE sef_status = 'sent' AND sef_id = 'S-1'");
    expect(rows[0].n).toBe(2);
  });

  it('with the default Noop providers no invoice ends up sent', async () => {
    const ids = await seedPending(3);
    await runDueJobs(db, [{ name: 'invoice-delivery', everyMs: 0, run: sweepInvoiceDelivery }], new Map(), {});
    const { rows } = await pool.query("SELECT sef_status, sef_error, pdf_status FROM invoice WHERE id = ANY($1)", [ids]);
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r).toEqual({ sef_status: 'failed', sef_error: 'sef_not_configured', pdf_status: 'failed' });
  });

  const state = async (id: string) =>
    (await pool.query('SELECT sef_status, sef_error, pdf_status, pdf_error FROM invoice WHERE id = $1', [id])).rows[0];

  it('a plain error on the SEF channel is outcome_unknown, on pdf it stays provider_error', async () => {
    const [id] = await seedPending(1);
    const boom: Providers = {
      ...none,
      sef: { send: async () => { throw new Error('socket hang up'); } },
      pdf: { render: async () => { throw new Error('renderer crashed'); } },
    };
    await runDueJobs(db, [jobWith(boom)], new Map(), process.env);
    expect(await state(id)).toMatchObject({ sef_status: 'failed', sef_error: 'outcome_unknown', pdf_status: 'failed', pdf_error: 'provider_error' });
  });

  it('a provider that hangs ends as outcome_unknown within the timeout', async () => {
    const [id] = await seedPending(1);
    const hang: Providers = { ...none, sef: { send: () => new Promise(() => undefined) } };
    const job: Job = { name: 'invoice-delivery', everyMs: 0, run: (tx, env) => sweepInvoiceDelivery(tx, env, hang, 50) };
    await runDueJobs(db, [job], new Map(), process.env);
    expect(await state(id)).toMatchObject({ sef_status: 'failed', sef_error: 'outcome_unknown' });
  });

  it('an invoice voided between claim and send is not sent and the reason is recorded', async () => {
    const [id] = await seedPending(1);
    let called = 0;
    const providers: Providers = { ...none, sef: { send: async () => { called++; return { sefId: 'x' }; } } };
    const job: Job = {
      name: 'invoice-delivery',
      everyMs: 0,
      run: async (tx, env) => {
        const out = await sweepInvoiceDelivery(tx, env, providers);
        if (typeof out === 'number') throw new Error('expected an afterCommit outcome');
        const send = out.afterCommit!;
        return {
          ...out,
          afterCommit: async (d: Db, e: NodeJS.ProcessEnv) => {
            await pool.query("UPDATE invoice SET status = 'void', voided_at = now(), void_reason = 'test' WHERE id = $1", [id]);
            await send(d, e);
          },
        };
      },
    };
    await runDueJobs(db, [job], new Map(), process.env);
    expect(called).toBe(0);
    expect(await state(id)).toMatchObject({ sef_status: 'failed', sef_error: 'invoice_void' });
  });

  it('the shipped job list contains invoice-delivery wired to the sweep', async () => {
    const { JOBS } = await import('../jobs');
    const job = JOBS.find((j) => j.name === 'invoice-delivery');
    expect(job?.run).toBe(sweepInvoiceDelivery);
  });
});
