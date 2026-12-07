import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import type { Providers } from '../../../admin-api/src/billing/providers/providers';
import type { Db } from '../../../admin-api/src/db/database.module';
import { seedBillable, seedIssuedInvoice } from '../../../admin-api/test/billing-fixtures';
import { resetDb, setupTestDb } from '../../../admin-api/test/db-harness';
import { Job, runDueJobs } from '../jobs';
import { sweepInvoiceReminders } from './invoice-reminders';

describe('invoice-reminders job', () => {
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

  const run = async (providers?: Providers) => {
    const job: Job = { name: 'invoice-reminders', everyMs: 0, run: (tx, env) => sweepInvoiceReminders(tx, env, providers) };
    return (await runDueJobs(db, [job], new Map(), {}))['invoice-reminders'];
  };
  const notices = async (id: string) =>
    (await db.execute<{ error: string | null }>(sql`SELECT error FROM invoice_notice WHERE invoice_id = ${id} ORDER BY day`)).rows;
  // Moves every notice of the invoice back in time, so the next run sees an older reminder.
  const ageNotices = (id: string, days: number) =>
    db.execute(sql`UPDATE invoice_notice SET day = day - ${days}::int WHERE invoice_id = ${id}`);

  async function overdue(opts: { email?: string | null; status?: 'issued' | 'paid'; dueDate?: string } = {}) {
    const b = await seedBillable(db, { email: opts.email });
    const inv = await seedIssuedInvoice(db, {
      subscriptionId: b.subscriptionId,
      totalMinor: 100_000,
      status: opts.status,
      dueDate: opts.dueDate ?? '2020-01-01',
    });
    return inv.invoiceId;
  }

  it('sends one reminder to an overdue invoice and records the Noop error', async () => {
    const id = await overdue();
    expect(await run()).toBe(1);
    expect(await notices(id)).toEqual([{ error: 'email_not_configured' }]);
  });

  it('does not repeat on the same day, repeats after 8 days, stops after 3', async () => {
    const id = await overdue();
    await run();
    expect(await run()).toBe(0);
    expect(await notices(id)).toHaveLength(1);

    // 6 days later is still too soon.
    await ageNotices(id, 6);
    expect(await run()).toBe(0);

    await ageNotices(id, 2);
    expect(await run()).toBe(1);
    expect(await notices(id)).toHaveLength(2);

    await ageNotices(id, 8);
    expect(await run()).toBe(1);
    expect(await notices(id)).toHaveLength(3);

    await ageNotices(id, 30);
    expect(await run()).toBe(0);
    expect(await notices(id)).toHaveLength(3);
  });

  it('skips invoices that are not overdue, are paid, or have no client email', async () => {
    const ok = await overdue();
    await overdue({ dueDate: '2999-01-01' });
    await overdue({ status: 'paid' });
    await overdue({ email: null });
    await overdue({ email: '' });
    expect(await run()).toBe(1);
    const { rows } = await db.execute<{ invoice_id: string }>(sql`SELECT invoice_id FROM invoice_notice`);
    expect(rows).toEqual([{ invoice_id: ok }]);
  });

  it('a mailer that works leaves error null; a crash leaves the plain code', async () => {
    const id = await overdue();
    const sent: string[] = [];
    const providers: Providers = {
      sef: { send: async () => ({ sefId: 'x' }) },
      pdf: { render: async () => ({ ref: 'x' }) },
      mailer: { send: async (m) => void sent.push(m.to) },
    };
    await run(providers);
    expect(sent).toHaveLength(1);
    expect(await notices(id)).toEqual([{ error: null }]);

    await ageNotices(id, 8);
    await run({ ...providers, mailer: { send: async () => { throw new Error('smtp password hunter2'); } } });
    expect((await notices(id)).map((n) => n.error)).toEqual([null, 'provider_error']);
  });
});
