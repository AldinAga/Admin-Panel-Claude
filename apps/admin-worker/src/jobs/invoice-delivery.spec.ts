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

  it('two workers at once send each invoice once', async () => {
    const ids = await seedPending(6);
    const calls = new Map<string, number>();
    const providers: Providers = {
      ...none,
      sef: {
        send: async (inv) => {
          calls.set(inv.id, (calls.get(inv.id) ?? 0) + 1);
          await new Promise((r) => setTimeout(r, 20));
          return { sefId: 'S' };
        },
      },
    };
    await Promise.all([runDueJobs(db, [jobWith(providers)], new Map()), runDueJobs(db, [jobWith(providers)], new Map())]);
    expect(calls.size).toBe(ids.length);
    expect([...calls.values()].every((n) => n === 1)).toBe(true);
  });

  it('with the default Noop providers no invoice ends up sent', async () => {
    const ids = await seedPending(3);
    await runDueJobs(db, [{ name: 'invoice-delivery', everyMs: 0, run: sweepInvoiceDelivery }], new Map(), {});
    const { rows } = await pool.query("SELECT sef_status, sef_error, pdf_status FROM invoice WHERE id = ANY($1)", [ids]);
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r).toEqual({ sef_status: 'failed', sef_error: 'sef_not_configured', pdf_status: 'failed' });
  });

  it('the shipped job list contains invoice-delivery wired to the sweep', async () => {
    const { JOBS } = await import('../jobs');
    const job = JOBS.find((j) => j.name === 'invoice-delivery');
    expect(job?.run).toBe(sweepInvoiceDelivery);
  });
});
