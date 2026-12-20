import { isIP } from 'node:net';
import type { NextFunction, Request, Response } from 'express';

// Behind a Cloudflare Tunnel the real visitor address is in CF-Connecting-IP.
// The header is believed only when the socket peer is itself a trusted proxy
// (cloudflared, per TRUST_PROXY); from anyone else it is ignored, because any
// caller can send it. The value is appended to X-Forwarded-For (never replacing
// what is there), so Express' own `req.ip` (rate limits, audit `ip`) stays the
// single source of the address: the walk from the right stops at it.
// A repeated header arrives joined with ", " and a value with a port is not an
// address, so both fail isIP and are ignored.
export function cfConnectingIp(req: Request, _res: Response, next: NextFunction): void {
  const trust = req.app.get('trust proxy fn') as (addr: string, i: number) => boolean;
  const peer = req.socket.remoteAddress;
  const raw = req.headers['cf-connecting-ip'];
  const ip = typeof raw === 'string' ? raw.trim() : '';
  if (peer && trust(peer, 0) && isIP(ip) !== 0) {
    const existing = req.headers['x-forwarded-for'];
    req.headers['x-forwarded-for'] = existing ? `${Array.isArray(existing) ? existing.join(', ') : existing}, ${ip}` : ip;
  }
  next();
}

// Rate-limit bucket for an address. One IPv6 customer holds a whole /64, so a
// per-address bucket would let one attacker mint 2^64 of them: IPv6 collapses to
// its /64, IPv4 and IPv4-mapped IPv6 stay as they are. Audit rows keep the full address.
export function ipBucket(ip: string | undefined): string {
  if (!ip) return 'unknown';
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  const addr = ip.split('%')[0];
  if (isIP(addr) !== 6) return ip;
  const [head, tail] = addr.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const embeddedV4 = t.length > 0 && t[t.length - 1].includes('.') ? 1 : 0;
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length - embeddedV4).fill('0'), ...t];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}
