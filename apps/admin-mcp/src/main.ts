import { ConfirmStore } from './confirm';
import { Dispatcher } from './dispatcher';
import { createHttpServer } from './server';
import { notifierFromEnv } from './telegram';

// Production start. Everything comes from the environment (an env file on the server, never from the repo):
//   ADMIN_API_URL       base URL of admin-api inside the Docker network, for example http://admin-api:4100
//   ADMIN_MCP_PORT      listening port, default 4200
//   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID   same bot and chat as admin-api's alerts (optional; without them no notice)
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

const dispatcher = new Dispatcher({
  upstreamUrl: upstream,
  store: new ConfirmStore(),
  notifier: notifierFromEnv(process.env, log),
  log,
});
const app = createHttpServer({ dispatcher, log });
app.server.listen(port, '0.0.0.0', () => log(`admin-mcp listening on ${port}`));

const stop = (): void => {
  void app.close().finally(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
