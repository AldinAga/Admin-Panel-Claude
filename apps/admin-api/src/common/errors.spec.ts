import { ArgumentsHost, Logger } from '@nestjs/common';
import { Pool } from 'pg';
import type { Db } from '../db/database.module';
import * as schema from '../db/schema';
import { resetDb, setupTestDb } from '../../test/db-harness';
import { AllExceptionsFilter, DomainError, safeErrorMessage, safeErrorText } from './errors';

// Final-review minor 8: a failed query used to be logged with drizzle's
// "params:" line, which carries the values of the statement - emails, names,
// activation-code hashes. Logs outlive the database row's retention rules.
describe('database errors are described without their parameters', () => {
  let pool: Pool;
  let db: Db;
  const SECRET_KEY = 'tajni_kljuc_proizvoda';
  const SECRET_NAME = 'Poverljivo Ime Klijenta';

  beforeAll(async () => {
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  async function duplicateKeyError(): Promise<Error> {
    await db.insert(schema.product).values({ key: SECRET_KEY, name: 'prvi' });
    try {
      await db.insert(schema.product).values({ key: SECRET_KEY, name: SECRET_NAME });
    } catch (err) {
      return err as Error;
    }
    throw new Error('the duplicate insert did not fail');
  }

  it('the raw driver error DOES carry the parameters (so the assertions below are not vacuous)', async () => {
    const err = await duplicateKeyError();
    expect(`${err.message}\n${err.stack}`).toContain(SECRET_NAME);
  });

  it('safeErrorMessage / safeErrorText keep the SQLSTATE, the message and the constraint, and nothing else', async () => {
    const err = await duplicateKeyError();
    for (const text of [safeErrorMessage(err), safeErrorText(err)]) {
      expect(text).toContain('23505');
      expect(text).toContain('product_key_key');
      expect(text).not.toContain(SECRET_NAME);
      expect(text).not.toContain('params');
      // The pg DETAIL line ("Key (key)=(...) already exists") repeats the value too.
      expect(text).not.toContain(SECRET_KEY);
    }
  });

  it('a wrapper error whose text has a params: section but no driver cause is cut before it', () => {
    const err = new Error('Failed query: select 1\nparams: a@b.rs,hunter2');
    expect(safeErrorMessage(err)).not.toContain('hunter2');
    expect(safeErrorMessage(err)).toContain('Failed query');
    expect(safeErrorText(err)).not.toContain('hunter2');
  });

  it('other errors are unchanged: DomainError keeps code and text, a plain Error keeps its stack in the text form', () => {
    expect(safeErrorMessage(new DomainError('no_signing_key', 'Nema ključa.', 503))).toBe('no_signing_key: Nema ključa.');
    const plain = new Error('boom');
    expect(safeErrorMessage(plain)).toBe('boom');
    expect(safeErrorText(plain)).toBe(plain.stack);
    expect(safeErrorMessage('niz')).toBe('niz');
  });

  it('AllExceptionsFilter logs a failed query without its parameters and still answers 500 internal_error', async () => {
    const err = await duplicateKeyError();
    const logged: string[] = [];
    jest.spyOn(Logger.prototype, 'error').mockImplementation((m: unknown) => void logged.push(String(m)));
    const res = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
    const host = { switchToHttp: () => ({ getResponse: () => res }) } as unknown as ArgumentsHost;

    new AllExceptionsFilter().catch(err, host);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'internal_error' }));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('23505');
    expect(logged[0]).not.toContain(SECRET_NAME);
    jest.restoreAllMocks();
  });
});
