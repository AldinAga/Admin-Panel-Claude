import { isIP } from 'node:net';
import type { NextFunction, Request, Response } from 'express';

// Behind a Cloudflare Tunnel the real visitor address is in CF-Connecting-IP.
// The header is believed only when the socket peer is itself a trusted proxy
// (cloudflared, per TRUST_PROXY); from anyone else it is ignored, because any
// caller can send it. The value is moved into X-Forwarded-For so that Express'
// own `req.ip` (rate limits, audit `ip`) stays the single source of the address.
export function cfConnectingIp(req: Request, _res: Response, next: NextFunction): void {
  const trust = req.app.get('trust proxy fn') as (addr: string, i: number) => boolean;
  const peer = req.socket.remoteAddress;
  const raw = req.headers['cf-connecting-ip'];
  const ip = typeof raw === 'string' ? raw.trim() : '';
  if (peer && trust(peer, 0) && isIP(ip) !== 0) req.headers['x-forwarded-for'] = ip;
  next();
}
