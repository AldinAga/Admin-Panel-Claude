import { Controller, Module, Get, INestApplication, InternalServerErrorException, ServiceUnavailableException } from '@nestjs/common';
import request from 'supertest';
import { DomainError } from '../src/common/errors';
import { sql } from 'drizzle-orm';
import type { Db } from '../src/db/database.module';
import { createTestApp } from './app-harness';

@Controller()
class BoomController {
  @Get('boom')
  boom(): never {
    throw new DomainError('x_code', 'Poruka', 409);
  }

  @Get('http500')
  http500(): never {
    throw new InternalServerErrorException('detail');
  }

  @Get('http503')
  http503(): never {
    throw new ServiceUnavailableException('db host 10.0.0.5 down');
  }

  @Get('crash')
  crash(): never {
    throw new Error('secret internal detail');
  }
}

@Module({ controllers: [BoomController] })
class BoomModule {}

describe('health and error mapping (e2e)', () => {
  let app: INestApplication;
  let db: Db;

  beforeAll(async () => {
    // AppModule now includes the database, so build it against the test DB.
    ({ app, db } = await createTestApp([BoomModule]));
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => jest.restoreAllMocks());

  it('GET /health returns 200 { status: ok }', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('GET /health/worker is 503 { stale, ageSeconds: null } before the worker ever beat', async () => {
    const res = await request(app.getHttpServer()).get('/health/worker').expect(503);
    expect(res.body).toEqual({ status: 'stale', ageSeconds: null });
  });

  it('GET /health/worker is 200 for a fresh beat and 503 with the age once it is older than three intervals', async () => {
    await db.execute(sql`INSERT INTO worker_heartbeat (id, beat_at) VALUES ('worker', now() - interval '170 seconds')`);
    const fresh = await request(app.getHttpServer()).get('/health/worker').expect(200);
    expect(fresh.body.status).toBe('ok');
    expect(fresh.body.ageSeconds).toBeGreaterThanOrEqual(170);
    await db.execute(sql`UPDATE worker_heartbeat SET beat_at = now() - interval '200 seconds'`);
    const stale = await request(app.getHttpServer()).get('/health/worker').expect(503);
    expect(stale.body.status).toBe('stale');
    expect(stale.body.ageSeconds).toBeGreaterThanOrEqual(200);
    expect(Object.keys(stale.body).sort()).toEqual(['ageSeconds', 'status']);
  });

  it('GET /v1/health/alerts (the route the tunnel reaches) is 200 ok with nothing waiting, 200 delayed while an alert is retried, 503 failing once one gave up; counts only', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, ALERT_PROVIDER: 'telegram' });
    const ok = await request(app.getHttpServer()).get('/v1/health/alerts').expect(200);
    expect(ok.body).toEqual({ status: 'ok', undelivered: 0, gaveUp: 0 });
    await db.execute(sql`INSERT INTO alert_state (key, attempts, next_try_at_ms) VALUES ('stale:a', 2, 5000)`);
    const delayed = await request(app.getHttpServer()).get('/v1/health/alerts').expect(200);
    expect(delayed.body).toEqual({ status: 'delayed', undelivered: 1, gaveUp: 0 });
    await db.execute(sql`INSERT INTO alert_state (key, attempts, gave_up, next_try_at_ms) VALUES ('job:b', 5, true, 9000)`);
    const failing = await request(app.getHttpServer()).get('/v1/health/alerts').expect(503);
    expect(failing.body).toEqual({ status: 'failing', undelivered: 2, gaveUp: 1 });
    expect(Object.keys(failing.body).sort()).toEqual(['gaveUp', 'status', 'undelivered']);
  });

  it('GET /v1/health/alerts is 503 for an abandoned alert even with fewer than five tries, and ok again once it is cleared', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, ALERT_PROVIDER: 'telegram' });
    await db.execute(sql`DELETE FROM alert_state`);
    await db.execute(sql`INSERT INTO alert_state (key, attempts) VALUES ('undelivered:stale:a', 1)`);
    const res = await request(app.getHttpServer()).get('/v1/health/alerts').expect(503);
    expect(res.body).toEqual({ status: 'failing', undelivered: 1, gaveUp: 0 });
    await db.execute(sql`DELETE FROM alert_state`);
    await request(app.getHttpServer()).get('/v1/health/alerts').expect(200);
  });

  it('maps a DomainError to its status with { code, message }', async () => {
    const res = await request(app.getHttpServer()).get('/boom').expect(409);
    expect(res.body).toEqual({ code: 'x_code', message: 'Poruka' });
  });

  it('turns an unexpected Error into a generic 500 without leaking its text', async () => {
    const res = await request(app.getHttpServer()).get('/crash').expect(500);
    expect(res.body.code).toBe('internal_error');
    expect(res.body.message).toBe('Došlo je do neočekivane greške. Pokušajte ponovo.');
    expect(res.text).not.toContain('secret internal detail');
  });

  it.each([
    ['http500', 500, 'detail'],
    ['http503', 503, '10.0.0.5'],
  ])('hides the text of a 5xx HttpException on /%s', async (path, status, secret) => {
    const res = await request(app.getHttpServer()).get('/' + path).expect(status);
    expect(res.body).toEqual({
      code: 'internal_error',
      message: 'Došlo je do neočekivane greške. Pokušajte ponovo.',
    });
    expect(res.text).not.toContain(secret);
  });

  it('maps an unknown route to { code: http_404, message }', async () => {
    const res = await request(app.getHttpServer()).get('/nope').expect(404);
    expect(res.body.code).toBe('http_404');
    expect(typeof res.body.message).toBe('string');
  });
});
