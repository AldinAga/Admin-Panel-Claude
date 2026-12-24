import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';

// The limit is read when the key service is built, so it is set before the app is.
describe('automation key rate limit (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    process.env.API_KEY_RATE_LIMIT_PER_MINUTE = '3';
    ({ app, db } = await createTestApp());
  });
  afterAll(async () => {
    delete process.env.API_KEY_RATE_LIMIT_PER_MINUTE;
    await app.close();
  });

  it('answers 429 rate_limited past the limit, per key; sessions and other keys are not counted against it', async () => {
    const op = await seedOperator(db, { email: 'owner@example.com', roles: ['owner'] });
    const session = await loginToken(app, op);
    const make = async () =>
      (await http().post('/admin/v1/api-keys').set(bearer(session)).set('X-TOTP', await totpFor(op.totpSecret)).send({ name: 'k', scope: ['read'] }).expect(201)).body
        .key as string;
    const one = await make();
    const two = await make();

    for (let i = 0; i < 3; i++) await http().get('/admin/v1/auth/me').set(bearer(one)).expect(200);
    const res = await http().get('/admin/v1/auth/me').set(bearer(one)).expect(429);
    expect(res.body.code).toBe('rate_limited');
    await http().get('/admin/v1/auth/me').set(bearer(one)).expect(429);

    await http().get('/admin/v1/auth/me').set(bearer(two)).expect(200);
    for (let i = 0; i < 5; i++) await http().get('/admin/v1/auth/me').set(bearer(session)).expect(200);
  });
});
