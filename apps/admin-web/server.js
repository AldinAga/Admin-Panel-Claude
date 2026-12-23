/**
 * Custom Next server. Its only job is to make the client address trustworthy.
 *
 * Next fills `x-forwarded-for` from the socket only when the header is absent
 * (`??=` in next/dist/server/base-server.js), so a browser-sent value would
 * otherwise reach the BFF, and from there the API's login throttle and audit
 * log, as the operator's address. We delete the browser-controllable headers
 * before Next sees the request, so the single value the BFF reads is
 * `socket.remoteAddress`.
 *
 * Behind a reverse proxy (Caddy) the socket address is the proxy's. Setting
 * TRUSTED_PROXY_ADDRESSES (same shapes as the API's TRUST_PROXY: empty/off,
 * a hop count 1-10, or a comma list of IPs/CIDRs) makes the header honoured
 * only when the direct peer is trusted: the address is the rightmost entry of
 * the chain that is not itself a trusted proxy. Default is off.
 *
 * Usage: `node server.js` (production, used by `start`) or `node server.js --dev`.
 */
const { createServer } = require('node:http');
const { BlockList, isIP } = require('node:net');

function parseTrustedProxies(raw) {
  const text = (raw ?? '').trim();
  if (text === '' || text.toLowerCase() === 'off') return () => false;
  const fail = (why) =>
    new Error(`TRUSTED_PROXY_ADDRESSES is invalid (${why}), got "${raw}". Allowed: empty or "off", a hop count 1-10, or comma-separated IPs/CIDRs.`);
  if (/^\d+$/.test(text)) {
    const hops = Number(text);
    if (hops < 1 || hops > 10) throw fail('hop count must be 1 to 10');
    return (_addr, i) => i < hops;
  }
  const list = new BlockList();
  for (const entry of text.split(',').map((e) => e.trim())) {
    const [addr, prefix, ...rest] = entry.split('/');
    const family = isIP(addr);
    if (family === 0 || rest.length > 0 || entry.includes('%')) throw fail(`"${entry}" is not an IP or CIDR`);
    const type = family === 4 ? 'ipv4' : 'ipv6';
    if (prefix === undefined) list.addAddress(addr, type);
    else if (/^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128)) list.addSubnet(addr, Number(prefix), type);
    else throw fail(`"${entry}" has a bad prefix`);
  }
  return (addr) => {
    const a = unmap(addr);
    const family = isIP(a);
    return family !== 0 && list.check(a, family === 4 ? 'ipv4' : 'ipv6');
  };
}

const unmap = (a) => (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(a) ? a.slice(7) : a);

// Same walk as proxy-addr (Express): from the socket outwards, skip trusted hops.
function resolveClientAddress(socketAddress, forwardedFor, trust) {
  const chain = [...String(forwardedFor ?? '').split(',').map((s) => s.trim()).filter(Boolean), socketAddress];
  let i = chain.length - 1;
  for (let hop = 0; i > 0 && trust(chain[i], hop); hop++) i--;
  return isIP(unmap(chain[i])) !== 0 ? chain[i] : socketAddress;
}

function stripClientAddressHeaders(req, trust = () => false) {
  const socketAddress = req.socket?.remoteAddress;
  const forwarded = req.headers['x-forwarded-for'];
  delete req.headers['x-forwarded-for'];
  delete req.headers['x-real-ip'];
  if (socketAddress && trust(socketAddress, 0)) {
    req.headers['x-forwarded-for'] = resolveClientAddress(socketAddress, Array.isArray(forwarded) ? forwarded.join(',') : forwarded, trust);
  }
}
// Production start gate of admin-web: the web half of apps/admin-api/src/production-gate.ts (same rules for the same
// variables, plain JS because the runtime image copies only this file). Only the ORIGINAL NODE_ENV counts: this file
// forces production below, so a developer's `node server.js` or the e2e run (NODE_ENV unset) is not affected.
// Staging sets ADMIN_DEPLOY_ENV=staging. All problems come in one error; messages name the variable, never its value.
function productionWebProblems(env) {
  if (env.NODE_ENV !== 'production' || env.ADMIN_DEPLOY_ENV === 'staging') return [];
  const problems = [];
  const isSet = (v) => v !== undefined && v.trim() !== '';
  if ((env.ADMIN_WEB_INSECURE_COOKIES ?? '').trim() !== '') {
    problems.push('ADMIN_WEB_INSECURE_COOKIES drops Secure from the session cookies (staging only; leave it unset)');
  }
  if (!isSet(env.ADMIN_API_URL)) {
    problems.push('ADMIN_API_URL is not set (the BFF would fall back to http://localhost:4100)');
  } else {
    let host = '';
    try {
      host = new URL(env.ADMIN_API_URL.trim()).hostname;
    } catch {
      problems.push('ADMIN_API_URL is not a valid URL');
    }
    if (['localhost', '127.0.0.1', '[::1]'].includes(host)) problems.push('ADMIN_API_URL points at localhost, the development default');
  }
  if (isSet(env.DEMO_ADMIN_TOKEN) && env.DEMO_ADMIN_TOKEN.trim().length < 32) {
    problems.push('DEMO_ADMIN_TOKEN is shorter than 32 characters (.env.example: at least 32, generated)');
  }
  // Same rule as TRUST_PROXY in the API: a hop count or a network trusts every container on it to choose the client address.
  const proxies = (env.TRUSTED_PROXY_ADDRESSES ?? '').trim();
  if (proxies !== '' && proxies.toLowerCase() !== 'off') {
    const exact = proxies.split(',').every((entry) => {
      const [addr, prefix, ...rest] = entry.trim().split('/');
      const family = isIP(addr);
      return family !== 0 && rest.length === 0 && (prefix === undefined || prefix === (family === 4 ? '32' : '128'));
    });
    if (!exact) problems.push('TRUSTED_PROXY_ADDRESSES must list exact proxy addresses, not a hop count or a network');
  }
  return problems;
}

function assertProductionWeb(env) {
  const problems = productionWebProblems(env);
  if (problems.length > 0) throw new Error(`Production start refused (NODE_ENV=production):\n- ${problems.join('\n- ')}`);
}
module.exports = { stripClientAddressHeaders, parseTrustedProxies, resolveClientAddress, productionWebProblems, assertProductionWeb };

if (require.main === module) {
  const dev = process.argv.includes('--dev');
  assertProductionWeb(process.env);
  if (!dev) process.env.NODE_ENV = 'production';
  const next = require('next');
  const port = Number(process.env.PORT) || 3100;
  const app = next({ dev, dir: __dirname });
  const handle = app.getRequestHandler();
  const trust = parseTrustedProxies(process.env.TRUSTED_PROXY_ADDRESSES);
  app.prepare().then(() => {
    createServer((req, res) => {
      stripClientAddressHeaders(req, trust);
      handle(req, res);
    }).listen(port, () => {
      console.log(`admin-web listening on port ${port}${dev ? ' (dev)' : ''}`);
    });
  });
}
