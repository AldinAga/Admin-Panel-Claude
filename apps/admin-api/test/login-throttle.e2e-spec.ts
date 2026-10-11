import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import { generateTotp } from '../src/operators/totp';
import { createTestApp, seedOperator } from './app-harness';

const RATE_LIMITED = {
  code: 'rate_limited',
  message: 'Previše pokušaja prijave. Pokušajte ponovo za nekoliko minuta.',
};

// Each test builds a fresh app so the in-memory counters start at zero.
// The email bucket is tested with the IP limit raised out of the way instead
// of faking other client IPs through X-Forwarded-For: "trust proxy" is not
// enabled (a spoofable header must not choose the bucket), so every supertest
// request comes from one IP and the two buckets are exercised independently.
import { loginThrottlers } from '../src/operators/login-throttle';

describe('login throttle (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  afterEach(async () => {
    await app.close();
  });

  const login = (email: string, password: string, totp = '000000') =>
    request(app.getHttpServer()).post('/admin/v1/auth/login').send({ email, password, totp });

  it('per IP: the 6th attempt within a minute is 429 even with correct credentials', async () => {
    ({ app, db } = await createTestApp([], { throttle: {} }));
    const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
    for (let i = 1; i <= 5; i++) {
      // Different emails each time, so only the IP bucket can be what trips.
      const res = await login(`nepoznat${i}@example.com`, 'pogresna-lozinka-1').expect(401);
      expect(res.body.code).toBe('invalid_credentials');
    }
    const res = await login(op.email, op.password, generateTotp(op.totpSecret)).expect(429);
    expect(res.body).toEqual(RATE_LIMITED);
  });

  it('THROTTLE_MULTIPLIER=2 doubles the per-IP login limit: the 11th attempt is the first refused', async () => {
    ({ app, db } = await createTestApp([], { throttle: { multiplier: 2 } }));
    for (let i = 1; i <= 10; i++) await login(`nepoznat${i}@example.com`, 'pogresna-lozinka-1').expect(401);
    expect((await login('nepoznat11@example.com', 'pogresna-lozinka-1').expect(429)).body).toEqual(RATE_LIMITED);
  });

  it('per email: the 11th attempt is 429, case-insensitively, other emails unaffected', async () => {
    ({ app, db } = await createTestApp([], { throttle: { ipLimit: 1000 } }));
    const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
    const other = await seedOperator(db, { email: 'bojan@example.com', roles: ['owner'] });
    for (let i = 1; i <= 10; i++) {
      // Alternate spelling: " ANA@..." must count in the same bucket as "ana@...".
      const email = i % 2 ? 'ana@example.com' : '  ANA@Example.com ';
      await login(email, 'pogresna-lozinka-1').expect(401);
    }
    const blocked = await login(op.email, op.password, generateTotp(op.totpSecret)).expect(429);
    expect(blocked.body).toEqual(RATE_LIMITED);
    await login(other.email, other.password, generateTotp(other.totpSecret)).expect(200);
  });

  it('requests with no usable email share an IP-derived bucket, not a real operator bucket', async () => {
    ({ app, db } = await createTestApp([], { throttle: { ipLimit: 1000 } }));
    const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
    const garbage = () => request(app.getHttpServer()).post('/admin/v1/auth/login').send({ email: 123 });
    for (let i = 0; i < 10; i++) await garbage().expect(401);
    expect((await garbage().expect(429)).body.code).toBe('rate_limited');
    // Garbage burned the IP-derived no-email bucket, not ana's.
    await login(op.email, op.password, generateTotp(op.totpSecret)).expect(200);
  });

  it('does not throttle other routes (limit 1, many calls to /me, /health and a wrong-token /operators)', async () => {
    ({ app, db } = await createTestApp([], { throttle: { ipLimit: 1, emailLimit: 1 } }));
    for (let i = 0; i < 8; i++) {
      const me = await request(app.getHttpServer()).get('/admin/v1/auth/me').expect(401);
      expect(me.body.code).toBe('session_invalid');
      await request(app.getHttpServer()).get('/health').expect(200);
      const ops = await request(app.getHttpServer()).post('/admin/v1/operators').send({}).expect(401);
      expect(ops.body.code).toBe('session_invalid');
    }
  });
});

describe('loginThrottlers multiplier', () => {
  it('multiplies every named limit, defaults and explicit overrides alike, and leaves ttl alone', () => {
    const base = loginThrottlers();
    const doubled = loginThrottlers({ multiplier: 2 });
    expect(doubled.map((t) => t.name)).toEqual(base.map((t) => t.name));
    expect(base.length).toBeGreaterThanOrEqual(10);
    base.forEach((t, i) => {
      expect(doubled[i].limit).toBe((t.limit as number) * 2);
      expect(doubled[i].ttl).toBe(t.ttl);
    });
    expect(loginThrottlers({ multiplier: 3, keysLimit: 4 }).find((t) => t.name === 'keys')?.limit).toBe(12);
  });
});
