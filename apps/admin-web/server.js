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
 * If a reverse proxy is ever put in front, trusting N hops has to be explicit
 * configuration (not a default); it is deliberately not implemented now.
 *
 * Usage: `node server.js` (production, used by `start`) or `node server.js --dev`.
 */
const { createServer } = require('node:http');

function stripClientAddressHeaders(req) {
  delete req.headers['x-forwarded-for'];
  delete req.headers['x-real-ip'];
}

module.exports = { stripClientAddressHeaders };

if (require.main === module) {
  const dev = process.argv.includes('--dev');
  if (!dev) process.env.NODE_ENV = 'production';
  const next = require('next');
  const port = Number(process.env.PORT) || 3100;
  const app = next({ dev, dir: __dirname });
  const handle = app.getRequestHandler();
  app.prepare().then(() => {
    createServer((req, res) => {
      stripClientAddressHeaders(req);
      handle(req, res);
    }).listen(port, () => {
      console.log(`admin-web listening on port ${port}${dev ? ' (dev)' : ''}`);
    });
  });
}
