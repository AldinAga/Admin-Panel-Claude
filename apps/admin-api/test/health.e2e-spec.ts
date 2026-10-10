import { Controller, Get, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { DomainError } from '../src/common/errors';

@Controller()
class BoomController {
  @Get('boom')
  boom(): never {
    throw new DomainError('x_code', 'Poruka', 409);
  }

  @Get('crash')
  crash(): never {
    throw new Error('secret internal detail');
  }
}

describe('health and error mapping (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [BoomController],
    }).compile();
    app = mod.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /health returns 200 { status: ok }', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(200);
    expect(res.body).toEqual({ status: 'ok' });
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

  it('maps an unknown route to { code: http_404, message }', async () => {
    const res = await request(app.getHttpServer()).get('/nope').expect(404);
    expect(res.body.code).toBe('http_404');
    expect(typeof res.body.message).toBe('string');
  });
});
