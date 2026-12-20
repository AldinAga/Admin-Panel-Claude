import { Controller, Get, Req } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Request } from 'express';
import request from 'supertest';
import { configureApp } from '../app.setup';
import { cfConnectingIp, ipBucket } from './client-ip';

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

  it('accepts an IPv6 address and an IPv4-mapped one as they are written', async () => {
    expect(await ipSeen({ trust: TUNNEL, cf: true }, { 'CF-Connecting-IP': '2001:db8::5' })).toBe('2001:db8::5');
    expect(await ipSeen({ trust: TUNNEL, cf: true }, { 'CF-Connecting-IP': '::ffff:198.51.100.7' })).toMatch(/198\.51\.100\.7$/);
  });

  it('ignores a repeated header and an address with a port', async () => {
    expect(await ipSeen({ trust: TUNNEL, cf: true }, { 'CF-Connecting-IP': '198.51.100.7, 6.6.6.6' })).toMatch(LOOPBACK);
    expect(await ipSeen({ trust: TUNNEL, cf: true }, { 'CF-Connecting-IP': '198.51.100.7:443' })).toMatch(LOOPBACK);
    expect(await ipSeen({ trust: TUNNEL, cf: true }, { 'CF-Connecting-IP': '[2001:db8::5]:443' })).toMatch(LOOPBACK);
  });
});

describe('cfConnectingIp middleware', () => {
  const run = (peer: string, headers: Record<string, string | string[]>, trusted: string[]) => {
    const req = { app: { get: () => (a: string) => trusted.includes(a) }, socket: { remoteAddress: peer }, headers: { ...headers } };
    cfConnectingIp(req as never, {} as never, () => undefined);
    return req.headers['x-forwarded-for'];
  };

  it('appends after the existing X-Forwarded-For instead of replacing it', () => {
    expect(run('172.30.98.10', { 'cf-connecting-ip': '198.51.100.7', 'x-forwarded-for': '6.6.6.6' }, ['172.30.98.10'])).toBe('6.6.6.6, 198.51.100.7');
    expect(run('172.30.98.10', { 'cf-connecting-ip': '198.51.100.7' }, ['172.30.98.10'])).toBe('198.51.100.7');
  });

  it('leaves the headers alone for an untrusted peer', () => {
    expect(run('203.0.113.1', { 'cf-connecting-ip': '198.51.100.7', 'x-forwarded-for': '6.6.6.6' }, ['172.30.98.10'])).toBe('6.6.6.6');
    expect(run('203.0.113.1', { 'cf-connecting-ip': '198.51.100.7' }, ['172.30.98.10'])).toBeUndefined();
  });
});

describe('ipBucket', () => {
  it('keeps IPv4 and unmaps IPv4-mapped IPv6', () => {
    expect(ipBucket('198.51.100.7')).toBe('198.51.100.7');
    expect(ipBucket('::ffff:198.51.100.7')).toBe('198.51.100.7');
    expect(ipBucket(undefined)).toBe('unknown');
  });

  it('collapses IPv6 to its /64, however the address is written', () => {
    const net = '2001:db8:1:2::/64';
    expect(ipBucket('2001:db8:1:2::1')).toBe(net);
    expect(ipBucket('2001:0db8:0001:0002:ffff:ffff:ffff:ffff')).toBe(net);
    expect(ipBucket('2001:DB8:1:2:abcd::9')).toBe(net);
    expect(ipBucket('2001:db8:1:3::1')).not.toBe(net);
    expect(ipBucket('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(ipBucket('::1')).toBe('0:0:0:0::/64');
    expect(ipBucket('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
  });
});