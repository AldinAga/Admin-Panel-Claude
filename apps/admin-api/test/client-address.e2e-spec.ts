import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';

// supertest connects from loopback, which plays cloudflared here: it is the one trusted peer,
// so the CF-Connecting-IP it sends picks the client address. These specs fail if the
// throttlers or the audit trail read the socket address instead of req.ip.
const TUNNEL = ['127.0.0.1', '::1'];
const RATE_LIMITED = 'rate_limited';

describe('client address behind the tunnel (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  afterEach(async () => {
    await app.close();
  });

  const login = (cf: string) =>
    request(app.getHttpServer())
      .post('/admin/v1/auth/login')
      .set('CF-Connecting-IP', cf)
      .send({ email: `nepoznat-${Math.random()}@example.com`, password: 'pogresna-lozinka-1', totp: '000000' });
  const keys = (cf: string) => request(app.getHttpServer()).get('/v1/keys').set('CF-Connecting-IP', cf);

  it('login limit is per client address, not per proxy', async () => {
    ({ app } = await createTestApp([], { throttle: { ipLimit: 2, emailLimit: 1000 }, trustProxy: TUNNEL, trustCf: true }));
    await login('198.51.100.1').expect(401);
    await login('198.51.100.1').expect(401);
    expect((await login('198.51.100.1').expect(429)).body.code).toBe(RATE_LIMITED);
    await login('198.51.100.2').expect(401);
  });

  it('IPv6 clients share one bucket per /64, on the login and on GET /v1/keys', async () => {
    ({ app } = await createTestApp([], { throttle: { ipLimit: 2, emailLimit: 1000, keysLimit: 2 }, trustProxy: TUNNEL, trustCf: true }));
    await login('2001:db8:1:2::1').expect(401);
    await login('2001:db8:1:2:aaaa::2').expect(401);
    await login('2001:db8:1:2:ffff:ffff:ffff:ffff').expect(429);
    await login('2001:db8:1:3::1').expect(401);

    await keys('2001:db8:9:9::1');
    await keys('2001:db8:9:9:1::1');
    expect((await keys('2001:db8:9:9:2::1')).status).toBe(429);
    expect((await keys('2001:db8:9:8::1')).status).not.toBe(429);
  });

  it('without a trusted peer the header buys nothing: every caller shares the socket bucket', async () => {
    ({ app } = await createTestApp([], { throttle: { ipLimit: 2, emailLimit: 1000 }, trustProxy: ['10.9.9.9'], trustCf: true }));
    await login('198.51.100.1').expect(401);
    await login('198.51.100.2').expect(401);
    await login('198.51.100.3').expect(429);
  });

  it('the audit row carries the client address from the header, in full', async () => {
    ({ app, db } = await createTestApp([], { trustProxy: TUNNEL, trustCf: true }));
    const op = await seedOperator(db, { email: 'owner@example.com', roles: ['owner'] });
    const token = await loginToken(app, op);
    await request(app.getHttpServer())
      .post('/admin/v1/operators')
      .set('Authorization', `Bearer ${token}`)
      .set('X-TOTP', await totpFor(op.totpSecret))
      .set('CF-Connecting-IP', '2001:db8:1:2:aaaa::7')
      .send({ email: 'nova@example.com', name: 'Nova', password: 'privremena-lozinka-2', roles: ['finance'] })
      .expect(201);
    const rows = await db.select().from(schema.auditEvent);
    expect(rows.find((r) => r.action === 'operator.create')?.ip).toBe('2001:db8:1:2:aaaa::7');
  });

  it('B8: the TOTP lock and the key revocation rows carry the address that made the last wrong code', async () => {
    ({ app, db } = await createTestApp([], { trustProxy: TUNNEL, trustCf: true }));
    const op = await seedOperator(db, { email: 'owner@example.com', roles: ['owner'] });
    const session = await loginToken(app, op);
    const http = () => request(app.getHttpServer());
    // A route that asks for a fresh code; guards run before body validation, so a wrong code is refused whatever the body holds.
    const wrong = (token: string, cf: string) =>
      http()
        .post('/admin/v1/operators')
        .set('Authorization', `Bearer ${token}`)
        .set('X-TOTP', '000000')
        .set('CF-Connecting-IP', cf)
        .send({ email: 'x@example.com', name: 'X', roles: ['finance'] });
    const key = (
      await http()
        .post('/admin/v1/api-keys')
        .set('Authorization', `Bearer ${session}`)
        .set('X-TOTP', await totpFor(op.totpSecret))
        .send({ name: 'mcp', scope: ['read', 'write', 'sensitive'] })
        .expect(201)
    ).body.key as string;

    // The key is revoked on its 5th miss; the 5th comes from 198.51.100.77.
    for (let i = 0; i < 5; i++) await wrong(key, i === 4 ? '198.51.100.77' : '198.51.100.1').expect(401);
    // The session is locked on its 5th miss; the 5th comes from 2001:db8:5::9.
    for (let i = 0; i < 5; i++) await wrong(session, i === 4 ? '2001:db8:5::9' : '198.51.100.1').expect(401);

    const rows = await db.select().from(schema.auditEvent);
    expect(rows.find((r) => r.action === 'api_key.revoked_totp_failures')?.ip).toBe('198.51.100.77');
    expect(rows.find((r) => r.action === 'operator.totp_locked')?.ip).toBe('2001:db8:5::9');
  });
});
