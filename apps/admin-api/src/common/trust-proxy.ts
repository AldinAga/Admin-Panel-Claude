import { isIP } from 'node:net';

const fail = (raw: string, why: string) =>
  new Error(
    `Promenljiva okruženja TRUST_PROXY nije ispravna (${why}), dobijeno "${raw}". Dozvoljeno: prazno ili "off", ceo broj skokova 1-10, ili lista IP adresa/CIDR opsega razdvojenih zarezom.`,
  );

function isAddressOrCidr(entry: string): boolean {
  // node:net accepts IPv6 zone ids (fe80::1%eth0), which Express's proxy-addr
  // cannot match against a request address, so the entry would silently trust
  // nothing.
  if (entry.includes('%')) return false;
  const [addr, prefix, ...rest] = entry.split('/');
  if (rest.length > 0) return false;
  const family = isIP(addr);
  if (family === 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (family === 4 ? 32 : 128);
}

// Express "trust proxy" decides whether req.ip comes from the socket or from
// X-Forwarded-For, which is what every rate limit here is keyed on. Left off
// (the default) a client cannot choose its own bucket by sending a header; on
// with the wrong value the limiter would key on the proxy's address for every
// caller, or on a spoofable header. Because a typo in either direction is
// silent, anything that is not clearly one of the three accepted shapes stops
// the process at start-up instead of being passed to Express (which would read
// "yes" as a subnet name and "loopback"-style aliases as presets).
export function parseTrustProxy(raw: string | undefined): false | number | string[] {
  if (raw === undefined) return false;
  const text = raw.trim();
  if (text === '' || text.toLowerCase() === 'off') return false;

  if (/^\d+$/.test(text)) {
    const hops = Number(text);
    if (hops < 1 || hops > 10) throw fail(raw, 'broj skokova mora biti od 1 do 10');
    return hops;
  }

  const entries = text.split(',').map((e) => e.trim());
  const bad = entries.find((e) => !isAddressOrCidr(e));
  if (bad !== undefined) throw fail(raw, `"${bad}" nije IP adresa, CIDR opseg ni broj skokova`);
  return entries;
}
