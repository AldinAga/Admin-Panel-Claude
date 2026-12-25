import { ConfirmStore } from './confirm';
import { Dispatcher } from './dispatcher';
import { HotelRegistry, loadHotelUpstreams } from './hotel-upstreams';
import { PosConfigError, PosRegistry, loadPosUpstreams } from './pos-upstreams';
import { createHttpServer } from './server';
import { notifierFromEnv } from './telegram';

// Production start. Everything comes from the environment (an env file on the server, never from the repo):
//   ADMIN_API_URL       base URL of admin-api inside the Docker network, for example http://admin-api:4100
//   ADMIN_MCP_PORT      listening port, default 4200
//   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID   same bot and chat as admin-api's alerts (optional; without them no notice)
//   MCP_POS_UPSTREAMS_FILE   path of the JSON list of restaurant POS servers (optional; without it no POS tools)
//   MCP_HOTEL_UPSTREAMS_FILE path of the JSON list of hotels and their automation keys (optional; without it no hotel tools)
const log = (line: string): void => {
  console.log(`${new Date().toISOString()} ${line}`);
};

const upstream = process.env.ADMIN_API_URL?.trim();
if (!upstream) {
  console.error('ADMIN_API_URL is required');
  process.exit(1);
}
let parsed: URL;
try {
  parsed = new URL(upstream);
} catch {
  console.error('ADMIN_API_URL is not a valid URL');
  process.exit(1);
}
if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
  console.error('ADMIN_API_URL must be http or https');
  process.exit(1);
}

const port = Number(process.env.ADMIN_MCP_PORT ?? 4200);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('ADMIN_MCP_PORT must be a port number');
  process.exit(1);
}

// Restaurant POS tools exist only when a list of restaurants is given: a JSON file on the server (mode 600),
// [{"name":"...","url":"https://...","key":"mk_..."}]. It is validated here; an invalid file stops the start,
// and nothing from it is ever printed.
let pos: PosRegistry | undefined;
const posFile = process.env.MCP_POS_UPSTREAMS_FILE?.trim();
if (posFile) {
  try {
    pos = new PosRegistry(loadPosUpstreams(posFile, { warn: log }));
    log(`POS restaurants configured: ${pos.names().length}`);
  } catch (err) {
    console.error(err instanceof PosConfigError ? err.message : 'POS upstreams: the file could not be loaded');
    process.exit(1);
  }
} else {
  log('POS tools are off: MCP_POS_UPSTREAMS_FILE is not set');
}

// Hotel tools exist only when a list of hotels is given, the same way: a JSON file on the server (mode 600),
// [{"name":"...","url":"https://...","key":"mk_..."}] where key is that hotel's own automation key. Validated here;
// an invalid file stops the start, and nothing from it is ever printed.
let hotels: PosRegistry | undefined;
const hotelFile = process.env.MCP_HOTEL_UPSTREAMS_FILE?.trim();
if (hotelFile) {
  try {
    hotels = new HotelRegistry(loadHotelUpstreams(hotelFile, { warn: log }));
    log(`Hotels configured: ${hotels.names().length}`);
  } catch (err) {
    console.error(err instanceof PosConfigError ? err.message : 'Hotel upstreams: the file could not be loaded');
    process.exit(1);
  }
} else {
  log('Hotel tools are off: MCP_HOTEL_UPSTREAMS_FILE is not set');
}

const dispatcher = new Dispatcher({
  upstreamUrl: upstream,
  store: new ConfirmStore(),
  notifier: notifierFromEnv(process.env, log),
  log,
  pos,
  hotels,
});
const app = createHttpServer({ dispatcher, log });
app.server.listen(port, '0.0.0.0', () => log(`admin-mcp listening on ${port}`));

const stop = (): void => {
  void app.close().finally(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
