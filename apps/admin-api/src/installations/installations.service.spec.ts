import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { generateSigningKeyPair } from '@platform/licensing';
import { InstallationsService } from './installations.service';

// Wiring test: the e2e suite cannot place a period end inside the 1 ms after the check clock (the clock is the
// database's), and the predicate itself is pinned on a fixed clock in activation.e2e-spec.ts. What neither
// pins is that activate() really uses activationLapsedExpr at BOTH checks. A fake transaction records the SQL
// of the two period checks; a period check that fell back to the sweep's plain `<` carries no 1 ms margin.
describe('InstallationsService.activate: the period checks carry the 1 ms margin', () => {
  const dialect = new PgDialect();
  const MARGIN = /\+ interval '1 millisecond'/;

  function setup(lapsedAnswers: boolean[]) {
    const executed: string[] = [];
    const answers = [...lapsedAnswers];
    const claimed = [{ installationId: 'i-1', id: 'i-1' }];
    const tx = {
      execute: jest.fn(async (q: SQL) => {
        const text = dialect.sqlToQuery(q).sql;
        executed.push(text);
        if (/current_period_end/.test(text)) return { rows: [{ status: 'active', lapsed: answers.shift(), checked_at_ms: 1 }] };
        return { rows: [] };
      }),
      update: () => ({ set: () => ({ where: () => ({ returning: async () => claimed }) }) }),
    };
    const db = { transaction: <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx) };
    const service = new InstallationsService(db as never, {} as never, {} as never);
    const activate = () => service.activate({ code: 'ABCDEFGH23', publicKey: generateSigningKeyPair().publicKey });
    return { executed, activate, periodChecks: () => executed.filter((s) => /current_period_end/.test(s)) };
  }

  it('the first check (clock read once in a CTE) uses the margin', async () => {
    const t = setup([true]);
    await expect(t.activate()).rejects.toMatchObject({ status: 409, code: 'subscription_not_live' });
    const [first] = t.periodChecks();
    expect(first).toMatch(MARGIN);
    expect(first).toMatch(/clock_timestamp\(\)/);
    expect(first).toMatch(/FOR SHARE OF s/i);
  });

  it('the second check, after the installation UPDATE, uses the margin and refuses with 409', async () => {
    const t = setup([false, true]);
    await expect(t.activate()).rejects.toMatchObject({ status: 409, code: 'subscription_not_live' });
    const checks = t.periodChecks();
    expect(checks).toHaveLength(2);
    expect(checks[1]).toMatch(MARGIN);
    expect(checks[1]).toMatch(/clock_timestamp\(\)/);
  });
});
