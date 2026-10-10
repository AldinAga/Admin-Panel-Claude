import { Controller, Get, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { DomainError } from '../src/common/errors';

@Controller('boom')
class BoomController {
  @Get()
  boom(): never {
    throw new DomainError('x_code', 'Poruka', 409);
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
});
