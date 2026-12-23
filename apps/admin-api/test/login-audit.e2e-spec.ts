import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AuditService } from '../src/audit/audit.service';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import * as passwordModule from '../src/operators/password';
import { generateTotp } from '../src/operators/totp';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { resetDb } from './db-harness';

const GENERIC = { code: 'invalid_credentials', message: 'Neispravni pristupni podaci.' };
const TUNNEL = ['127.0.0.1', '::1'];

describe('operator login audit (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  const http = () => request(app.getHttpServer());
  const rows = () => db.select().from(schema.auditEvent).orderBy(schema.auditEvent.seq);
  const post = (body: Record<string, unknown>) => http().post('/admin/v1/auth/login').send(body);

  beforeAll(async () => {
    ({ app, db } = await createTestApp());
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(db);
  });
  afterEach(() => jest.restoreAllMocks());

  // Mutant: dropping the audit call from SessionsService.login leaves no row.
  it('a successful login writes one operator.login row: operator actor and entity, client address, nothing else', async () => {
    const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
    const token = await loginToken(app, op);
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      actorType: 'operator',
      actorId: op.id,
      action: 'operator.login',
      entityType: 'operator',
      entityId: op.id,
      before: null,
      after: null,
    });
    expect(all[0].ip).toBeTruthy();
    const text = JSON.stringify(all);
    for (const secret of [token, op.password, op.totpSecret, 'ana@example.com']) expect(text).not.toContain(secret);
    expect(await db.select().from(schema.operatorSession)).toHaveLength(1);
  });

  // Mutant: recording the success row outside the session transaction would leave a session with no row (or the reverse).
  it('a failing audit write fails the login closed: 500 and no session', async () => {
    const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
    jest.spyOn(app.get(AuditService), 'record').mockRejectedValueOnce(new Error('audit down'));
    await post({ email: op.email, password: op.password, totp: await totpFor(op.totpSecret) }).expect(500);
    expect(await db.select().from(schema.operatorSession)).toHaveLength(0);
  });

  // Mutant: any reason mapped to the wrong code, or the operator id dropped for a known email, fails one row.
  it.each([
    ['unknown_email', null],
    ['bad_password', 'known'],
    ['bad_totp', 'known'],
    ['inactive', 'known'],
    ['totp_replay', 'known'],
  ] as const)('a refused login (%s) writes one operator.login_failed row with the reason and a generic 401', async (reason, who) => {
    const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'], status: reason === 'inactive' ? 'disabled' : 'active' });
    const good = { email: op.email, password: op.password, totp: generateTotp(op.totpSecret, new Date()) };
    const body = {
      unknown_email: { ...good, email: 'niko@example.com' },
      bad_password: { ...good, password: 'pogresna-lozinka-1' },
      bad_totp: { ...good, totp: good.totp === '000000' ? '111111' : '000000' },
      inactive: good,
      totp_replay: good,
    }[reason];
    // The replay case first spends the code legitimately; that success row is not what is asserted below.
    if (reason === 'totp_replay') await post(good).expect(200);
    const res = await post(body).expect(401);
    expect(res.body).toEqual(GENERIC);
    const all = (await rows()).filter((r) => r.action !== 'operator.login');
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      actorType: 'system',
      actorId: null,
      action: 'operator.login_failed',
      entityType: 'operator',
      entityId: who === 'known' ? op.id : null,
      before: null,
      after: { reason },
    });
    expect(all[0].ip).toBeTruthy();
  });

  // Mutant: storing the submitted email (or a hash of it), the password or the code puts a canary into the serialised rows.
  it('no audit row holds the password, the code, the token or the typed email of an unknown account', async () => {
    const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
    const typo = 'hunter2-CANARY-pw@example.com';
    await post({ email: typo, password: 'lozinka-CANARY-1234', totp: '654321' }).expect(401);
    await post({ email: op.email, password: 'lozinka-CANARY-1234', totp: '654321' }).expect(401);
    await post({ email: 12345, password: ['x'], totp: {} }).expect(401);
    await post({}).expect(401);
    const token = await loginToken(app, op);
    const text = JSON.stringify(await rows());
    for (const secret of ['CANARY', 'hunter2', '654321', 'lozinka', typo, 'ana@example.com', op.password, op.totpSecret, token]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toMatch(/[0-9a-f]{40,}/i);
    expect((await rows()).map((r) => r.action)).toEqual(['operator.login_failed', 'operator.login_failed', 'operator.login_failed', 'operator.login_failed', 'operator.login']);
  });

  // Mutant: letting the audit error escape turns a 401 into a 500, which also tells an attacker the audit store is down.
  it('a failing audit write does not change the refusal: same 401 body for every reason', async () => {
    const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
    jest.spyOn(app.get(AuditService), 'record').mockRejectedValue(new Error('audit down'));
    for (const bad of [{ email: 'niko@example.com', password: 'x', totp: '000000' }, { email: op.email, password: 'pogresna-lozinka-1', totp: '000000' }]) {
      expect((await post(bad).expect(401)).body).toEqual(GENERIC);
    }
    expect(await rows()).toHaveLength(0);
  });

  // Mutant: an extra scrypt run (or none) for the known/unknown split would change the timing the existing parity test pins.
  it('every refusal still verifies the password exactly once, whatever the reason', async () => {
    const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
    const spy = jest.spyOn(passwordModule, 'verifyPassword');
    await post({ email: 'niko@example.com', password: 'bilo-sta-12345', totp: '123456' }).expect(401);
    await post({ email: op.email, password: 'bilo-sta-12345', totp: '123456' }).expect(401);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('an operator who logs in again gets a second operator.login row, newest last', async () => {
    const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
    await loginToken(app, op);
    await loginToken(app, op);
    expect((await rows()).map((r) => [r.action, r.entityId])).toEqual([['operator.login', op.id], ['operator.login', op.id]]);
  });
});

describe('operator login audit: client address (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  afterEach(async () => {
    await app.close();
  });
  const login = (body: Record<string, unknown>, cf?: string) => {
    const req = request(app.getHttpServer()).post('/admin/v1/auth/login');
    if (cf) req.set('CF-Connecting-IP', cf);
    return req.send(body);
  };

  // Mutant: reading the socket address instead of req.ip records the tunnel's address.
  it('success and failure rows carry the client address the throttle uses, in full', async () => {
    ({ app, db } = await createTestApp([], { trustProxy: TUNNEL, trustCf: true }));
    const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
    await login({ email: op.email, password: 'pogresna-lozinka-1', totp: '000000' }, '2001:db8:1:2:aaaa::7').expect(401);
    await login({ email: op.email, password: op.password, totp: await totpFor(op.totpSecret) }, '198.51.100.7').expect(200);
    const all = await db.select().from(schema.auditEvent).orderBy(schema.auditEvent.seq);
    expect(all.map((r) => [r.action, r.ip])).toEqual([
      ['operator.login_failed', '2001:db8:1:2:aaaa::7'],
      ['operator.login', '198.51.100.7'],
    ]);
  });

  // Mutant: trusting CF-Connecting-IP from any peer lets a caller write a forged address into the trail.
  it('from an untrusted peer the header is ignored: the row holds the socket address', async () => {
    ({ app, db } = await createTestApp([], { trustProxy: ['10.9.9.9'], trustCf: true }));
    await login({ email: 'niko@example.com', password: 'x', totp: '000000' }, '198.51.100.99').expect(401);
    const [row] = await db.select().from(schema.auditEvent);
    expect(row.ip).toBeTruthy();
    expect(row.ip).not.toBe('198.51.100.99');
  });
});

describe('operator login audit: throttled attempts (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  afterEach(async () => {
    await app.close();
  });
  const login = (email: string) => request(app.getHttpServer()).post('/admin/v1/auth/login').send({ email, password: 'pogresna-lozinka-1', totp: '000000' });
  const rows = () => db.select().from(schema.auditEvent).orderBy(schema.auditEvent.seq);

  // Mutant: recording in the guard on every refused request writes 8 throttled rows here instead of one.
  it('per IP: a burst of refused requests leaves ONE operator.login_throttled row, after the failed rows', async () => {
    ({ app, db } = await createTestApp([], { throttle: { ipLimit: 2, emailLimit: 1000 } }));
    await login('a@example.com').expect(401);
    await login('b@example.com').expect(401);
    for (let i = 0; i < 8; i++) expect((await login(`c${i}@example.com`).expect(429)).body.code).toBe('rate_limited');
    const all = await rows();
    expect(all.map((r) => r.action)).toEqual(['operator.login_failed', 'operator.login_failed', 'operator.login_throttled']);
    expect(all[2]).toMatchObject({ actorType: 'system', actorId: null, entityType: 'operator', entityId: null, before: null, after: { limit: 2, windowSeconds: 60 } });
    expect(all[2].ip).toBeTruthy();
    expect(JSON.stringify(all)).not.toMatch(/example\.com/);
  });

  it('per email: one throttled row, and the email is not stored', async () => {
    ({ app, db } = await createTestApp([], { throttle: { ipLimit: 1000, emailLimit: 2 } }));
    await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
    await login('ana@example.com').expect(401);
    await login('ana@example.com').expect(401);
    for (let i = 0; i < 4; i++) await login(i % 2 ? 'ana@example.com' : ' ANA@example.com').expect(429);
    const all = await rows();
    expect(all.filter((r) => r.action === 'operator.login_throttled')).toHaveLength(1);
    expect(all.filter((r) => r.action === 'operator.login_failed')).toHaveLength(2);
    expect(JSON.stringify(all).toLowerCase()).not.toContain('ana@example.com');
    expect((await db.select().from(schema.operatorSession))).toHaveLength(0);
  });

  it('a refused (429) request is not also recorded as a failed login', async () => {
    ({ app, db } = await createTestApp([], { throttle: { ipLimit: 1, emailLimit: 1000 } }));
    await login('a@example.com').expect(401);
    await login('b@example.com').expect(429);
    expect((await rows()).map((r) => r.action)).toEqual(['operator.login_failed', 'operator.login_throttled']);
  });
});
