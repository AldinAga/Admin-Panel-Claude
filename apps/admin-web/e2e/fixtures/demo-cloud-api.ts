import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/**
 * A stateful stand-in for the POS cloud-api's internal demo-tenants routes (the contract the BFF calls). It is a small
 * state machine, not canned answers: create is idempotent per key and respects the limit, reset and delete answer 404
 * for an unknown id and 409 for a tenant that is not a demo, and every create/reset hands out fresh credentials.
 *
 * Started by e2e/setup.ts in the Playwright global-setup process. The specs run in another process, so they steer and
 * inspect it over HTTP through the `/__` control routes, which exist only here and are never reachable from the app.
 * The token it expects is a fake one, set for the e2e processes only.
 */

export const DEMO_TOKEN = 'e2e-demo-token-0123456789abcdef0123456789abcdef';

interface Tenant {
  id: string;
  name: string;
  slug: string;
  demo: boolean;
  demoSeededAt: string;
  createdAt: string;
}

const NOT_FOUND = 'Restoran nije pronađen.';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fresh() {
  return {
    tenants: [] as Tenant[],
    keys: new Map<string, string>(),
    max: 20 as number | null,
    delayMs: 0,
    counters: { creates: 0, resets: 0, deletes: 0, listReads: 0 },
    lastOperator: '',
    tokenFailures: 0,
  };
}

export async function startDemoCloudApi(port: number): Promise<Server> {
  let s = fresh();

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const readBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  };
  const publicTenant = (t: Tenant) => ({
    id: t.id,
    name: t.name,
    slug: t.slug,
    locationId: `loc-${t.slug}`,
    demoSeededAt: t.demoSeededAt,
    demoSeedVersion: 1,
    createdAt: t.createdAt,
  });
  const credentials = (t: Tenant) => ({
    replayed: false,
    tenantId: t.id,
    name: t.name,
    locationId: `loc-${t.slug}`,
    ownerEmail: `vlasnik+${t.slug}@demo.test`,
    password: `Lz-${randomBytes(6).toString('hex')}`,
    demoSeededAt: t.demoSeededAt,
    employees: [
      { code: 'K1', name: 'Marko Konobar', role: 'konobar', pin: String(1000 + Math.floor(Math.random() * 9000)) },
      { code: 'K2', name: 'Ana Kuvarica', role: 'kuvar', pin: String(1000 + Math.floor(Math.random() * 9000)) },
    ],
  });
  const addTenant = (name: string, demo: boolean): Tenant => {
    const now = new Date().toISOString();
    const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}-${randomBytes(2).toString('hex')}`;
    const t: Tenant = { id: randomUUID(), name, slug, demo, demoSeededAt: now, createdAt: now };
    s.tenants.unshift(t);
    return t;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    const path = url.pathname;
    try {
      // Control routes for the specs.
      if (path.startsWith('/__')) {
        const body = req.method === 'POST' ? await readBody(req) : {};
        if (path === '/__reset') s = fresh();
        else if (path === '/__config') {
          if ('max' in body) s.max = body.max as number | null;
          if (typeof body.delayMs === 'number') s.delayMs = body.delayMs;
        } else if (path === '/__seed') return send(res, 201, publicTenant(addTenant(String(body.name ?? 'Seed'), body.demo !== false)));
        else if (path.startsWith('/__drop/')) s.tenants = s.tenants.filter((t) => t.id !== path.slice('/__drop/'.length));
        else if (path === '/__state') {
          return send(res, 200, { ...s.counters, lastOperator: s.lastOperator, tokenFailures: s.tokenFailures, tenants: s.tenants.map((t) => t.name) });
        }
        return send(res, 200, { ok: true });
      }

      const base = '/api/v1/internal/demo-tenants';
      if (path !== base && !path.startsWith(`${base}/`)) return send(res, 404, { message: 'Nepoznata putanja.' });

      // Every call must carry the shared job token and an operator label, as the BFF sends them.
      if (req.headers['x-internal-job-token'] !== DEMO_TOKEN) {
        s.tokenFailures += 1;
        return send(res, 401, { message: 'Neispravan token.' });
      }
      s.lastOperator = String(req.headers['x-operator'] ?? '');

      const rest = path.slice(base.length + 1);
      if (req.method === 'GET' && rest === 'config') {
        return send(res, 200, {
          mail: { allowed: false, misconfigured: false },
          fiscal: { blocked: false, reason: 'not_implemented' },
          limit: { max: s.max },
        });
      }
      if (req.method === 'GET' && rest === '') {
        s.counters.listReads += 1;
        // A tenant seeded with demo:false is listed on purpose: it stands for a row that stopped being a demo after the
        // operator's list was read, so reset and delete on it must answer 409.
        return send(res, 200, s.tenants.map(publicTenant));
      }
      if (req.method === 'POST' && rest === '') {
        s.counters.creates += 1;
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || key === '') return send(res, 400, { message: 'Nedostaje Idempotency-Key.' });
        const body = await readBody(req);
        await sleep(s.delayMs);
        const known = s.keys.get(key);
        const existing = known ? s.tenants.find((t) => t.id === known) : undefined;
        if (existing) return send(res, 200, { replayed: true, tenant: publicTenant(existing) });
        if (s.max !== null && s.tenants.filter((t) => t.demo).length >= s.max) {
          return send(res, 409, { message: 'Dostignut je najveći broj demo restorana.' });
        }
        const name = typeof body.name === 'string' && body.name ? body.name : `Demo restoran ${s.counters.creates}`;
        const t = addTenant(name, true);
        s.keys.set(key, t.id);
        return send(res, 201, credentials(t));
      }

      const [id, action] = rest.split('/');
      const tenant = s.tenants.find((t) => t.id === id);
      if (req.method === 'POST' && action === 'reset') {
        s.counters.resets += 1;
        await sleep(s.delayMs);
        if (!tenant) return send(res, 404, { message: NOT_FOUND });
        if (!tenant.demo) return send(res, 409, { message: 'Samo demo restoran može da se resetuje.' });
        tenant.demoSeededAt = new Date().toISOString();
        return send(res, 200, credentials(tenant));
      }
      if (req.method === 'DELETE' && action === undefined) {
        s.counters.deletes += 1;
        if (!tenant) return send(res, 404, { message: NOT_FOUND });
        if (!tenant.demo) return send(res, 409, { message: 'Samo demo restoran može da se obriše.' });
        s.tenants = s.tenants.filter((t) => t.id !== id);
        return send(res, 200, { deleted: true });
      }
      return send(res, 404, { message: 'Nepoznata putanja.' });
    } catch {
      return send(res, 500, { message: 'Greška mock servera.' });
    }
  });

  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', done);
  });
  return server;
}
