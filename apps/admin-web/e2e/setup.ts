import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// The admin-api test harness owns "which database may be wiped": it refuses any
// database whose name (as the server reports it) does not end in _test.
import { resetDb, setupTestDb } from '../../admin-api/test/db-harness';
import { DEMO_TOKEN, startDemoCloudApi } from './fixtures/demo-cloud-api';
import { E2E_DATABASE_URL, E2E_OWNER, E2E_PORTS } from './ports';

const APPS = resolve(__dirname, '..', '..');
const API_DIR = join(APPS, 'admin-api');
const WORKER_DIR = join(APPS, 'admin-worker');
const WEB_DIR = join(APPS, 'admin-web');

interface Started {
  name: string;
  child: ChildProcess;
  log: string;
}

function portInUse(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ port, host: '127.0.0.1' });
    socket.once('connect', () => {
      socket.destroy();
      done(true);
    });
    socket.once('error', () => done(false));
  });
}

async function tail(file: string, lines = 40): Promise<string> {
  try {
    return (await readFile(file, 'utf8')).split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '(no log)';
  }
}

// node is started directly (no shell), so kill() terminates the process itself
// rather than a cmd.exe wrapper that would leave the server running on Windows.
function start(name: string, script: string, cwd: string, env: Record<string, string>, logDir: string): Started {
  const log = join(logDir, `${name}.log`);
  const out = createWriteStream(log);
  const child = spawn(process.execPath, [script], { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.pipe(out);
  child.stderr?.pipe(out);
  return { name, child, log };
}

async function waitFor(started: Started, url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = 'no attempt';
  while (Date.now() < deadline) {
    if (started.child.exitCode !== null) {
      throw new Error(`${started.name} exited with code ${started.child.exitCode}:\n${await tail(started.log)}`);
    }
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
      if (res.status < 500) return;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = String((err as Error & { cause?: unknown }).cause ?? err);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${started.name} did not answer ${url} within ${timeoutMs} ms (last: ${last}):\n${await tail(started.log, 15)}`);
}

async function waitForLog(started: Started, pattern: RegExp, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (started.child.exitCode !== null) {
      throw new Error(`${started.name} exited with code ${started.child.exitCode}:\n${await tail(started.log)}`);
    }
    if (pattern.test(await tail(started.log, 200))) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${started.name} did not log ${pattern} within ${timeoutMs} ms:\n${await tail(started.log)}`);
}

/** Runs the real bootstrap-owner CLI with the password piped on stdin and returns the TOTP secret it prints. */
async function bootstrapOwner(env: Record<string, string>): Promise<string> {
  const child = spawn(
    process.execPath,
    [join('dist', 'operators', 'bootstrap-owner.js'), '--email', E2E_OWNER.email, '--name', E2E_OWNER.name],
    { cwd: API_DIR, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
  child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
  child.stdin.end(`${E2E_OWNER.password}\n`);
  const code = await new Promise<number | null>((done) => child.once('exit', done));
  if (code !== 0) throw new Error(`bootstrap-owner failed (${code}): ${stderr || stdout}`);
  const uri = stdout.match(/otpauth:\/\/\S+/)?.[0];
  const secret = uri ? new URL(uri).searchParams.get('secret') : null;
  if (!secret) throw new Error(`bootstrap-owner printed no otpauth URI: ${stdout}`);
  return secret;
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const started: Started[] = [];
  const keysDir = await mkdtemp(join(tmpdir(), 'admin-panel-e2e-keys-'));
  const logDir = await mkdtemp(join(tmpdir(), 'admin-panel-e2e-logs-'));
  let demoApi: Awaited<ReturnType<typeof startDemoCloudApi>> | undefined;

  const teardown = async () => {
    demoApi?.close();
    for (const s of started.reverse()) {
      if (s.child.exitCode === null) {
        const exited = new Promise((done) => s.child.once('exit', done));
        s.child.kill();
        await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
      }
    }
    await rm(keysDir, { recursive: true, force: true });
    console.log(`E2E process logs kept in ${logDir}`);
  };

  try {
    for (const [name, port] of Object.entries(E2E_PORTS)) {
      // A leftover server from an aborted run would silently answer in place of the fresh one.
      if (await portInUse(port)) throw new Error(`E2E ${name} port ${port} is already in use; stop that process first.`);
    }

    // setupTestDb creates the database if missing, applies every migration and
    // refuses a non-_test database; resetDb then empties it except the seeded roles.
    process.env.DATABASE_URL = E2E_DATABASE_URL;
    const { pool, db } = await setupTestDb();
    try {
      await resetDb(db);
    } finally {
      await pool.end();
    }

    const shared = { DATABASE_URL: E2E_DATABASE_URL, SIGNING_KEYS_DIR: keysDir };
    process.env.E2E_OWNER_TOTP_SECRET = await bootstrapOwner(shared);

    // Billing: Noop providers (nothing leaves the machine) and an obviously fake seller, so manual
    // invoicing works. Set here, for the e2e processes only. Auto-invoicing stays off.
    const billing = {
      BILLING_AUTO_INVOICE: 'false',
      BILLING_SEF_MODE: 'off',
      SEF_PROVIDER: 'noop',
      INVOICE_PDF_PROVIDER: 'noop',
      MAIL_PROVIDER: 'noop',
      BILLING_SELLER_NAME: 'E2E Test Seller (not real)',
      BILLING_SELLER_PIB: '000000000',
      BILLING_SELLER_MB: '00000000',
      BILLING_SELLER_ADDRESS: 'Test Street 0, Nowhere',
      BILLING_SELLER_ACCOUNT: '000-0000000000000-00',
    };

    const api = start(
      'admin-api',
      join('dist', 'main.js'),
      API_DIR,
      // The whole flow comes from one address (the BFF), so the per-address throttles are widened.
      { ...shared, ...billing, ADMIN_API_PORT: String(E2E_PORTS.api), THROTTLE_MULTIPLIER: '50' },
      logDir,
    );
    started.push(api);
    await waitFor(api, `http://127.0.0.1:${E2E_PORTS.api}/health`, 60_000);

    // The real worker process, polling fast so the re-issued licence shows up within seconds.
    const worker = start('admin-worker', join('dist', 'admin-worker', 'src', 'main.js'), WORKER_DIR, { ...shared, ...billing, WORKER_POLL_MS: '200' }, logDir);
    started.push(worker);
    await waitForLog(worker, /Outbox worker started/, 30_000);

    // The POS cloud-api demo routes, as a stateful mock with a fake token (e2e/fixtures/demo-cloud-api.ts).
    demoApi = await startDemoCloudApi(E2E_PORTS.demo);

    const web = start(
      'admin-web',
      'server.js',
      WEB_DIR,
      {
        ADMIN_API_URL: `http://127.0.0.1:${E2E_PORTS.api}`,
        PORT: String(E2E_PORTS.web),
        DEMO_API_URL: `http://127.0.0.1:${E2E_PORTS.demo}/api/v1`,
        DEMO_ADMIN_TOKEN: DEMO_TOKEN,
      },
      logDir,
    );
    started.push(web);
    await waitFor(web, `http://127.0.0.1:${E2E_PORTS.web}/login`, 60_000);
  } catch (err) {
    await teardown();
    throw err;
  }
  return teardown;
}
