import { Controller, Get, Req } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Request } from 'express';
import request from 'supertest';
import { configureApp } from '../app.setup';

@Controller()
class WhoAmI {
  @Get('ip')
  ip(@Req() req: Request) {
    return { ip: req.ip };
  }
}

const LOOPBACK = /^(::ffff:)?127\.0\.0\.1$|^::1$/;

// supertest connects from loopback, so "loopback is trusted" plays cloudflared
// and "a different address is trusted" plays an attacker who reaches the API directly.
async function ipSeen(opts: { trust: string[] | false; cf: boolean }, headers: Record<string, string>) {
  const mod = await Test.createTestingModule({ controllers: [WhoAmI] }).compile();
  const app = mod.createNestApplication<NestExpressApplication>();
  configureApp(app, opts.trust, opts.cf);
  await app.init();
  try {
    const res = await request(app.getHttpServer()).get('/ip').set(headers).expect(200);
    return res.body.ip as string;
  } finally {
    await app.close();
  }
}

describe('CF-Connecting-IP', () => {
  const TUNNEL = ['127.0.0.1', '::1'];
  const spoof = { 'CF-Connecting-IP': '198.51.100.7' };

  it('is used when the request comes from the trusted tunnel peer', async () => {
    expect(await ipSeen({ trust: TUNNEL, cf: true }, spoof)).toBe('198.51.100.7');
  });

  it('wins over a client-prepended X-Forwarded-For', async () => {
    expect(await ipSeen({ trust: TUNNEL, cf: true }, { ...spoof, 'X-Forwarded-For': '6.6.6.6' })).toBe('198.51.100.7');
  });

  it('negative control: a spoofed header sent straight to the API is ignored', async () => {
    const seen = await ipSeen({ trust: ['10.9.9.9'], cf: true }, { ...spoof, 'X-Forwarded-For': '6.6.6.6' });
    expect(seen).toMatch(LOOPBACK);
  });

  it('is ignored when the switch is off, even from a trusted peer', async () => {
    expect(await ipSeen({ trust: TUNNEL, cf: false }, spoof)).toMatch(LOOPBACK);
  });

  it('falls back to the socket address when the header is not an address', async () => {
    expect(await ipSeen({ trust: TUNNEL, cf: true }, { 'CF-Connecting-IP': 'not-an-ip' })).toMatch(LOOPBACK);
  });
});
