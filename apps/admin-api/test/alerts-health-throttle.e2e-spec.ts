import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createTestApp } from './app-harness';

// GET /v1/health/alerts is public and runs a query, so it shares the per-address bucket of GET /v1/keys.
describe('GET /v1/health/alerts rate limit (e2e)', () => {
  let app: INestApplication;
  beforeAll(async () => {
    jest.replaceProperty(process, 'env', { ...process.env, ALERT_PROVIDER: 'noop' });
    ({ app } = await createTestApp([], { throttle: { ipLimit: 1000, emailLimit: 1000, keysLimit: 2 } }));
  });
  afterAll(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  it('answers the first calls and then 429 rate_limited', async () => {
    const get = () => request(app.getHttpServer()).get('/v1/health/alerts');
    expect((await get().expect(503)).body.status).toBe('disabled');
    expect((await get().expect(503)).body.status).toBe('disabled');
    const third = await get();
    expect(third.status).toBe(429);
    expect(third.body.code).toBe('rate_limited');
  });
});
