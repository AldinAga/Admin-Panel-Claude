// Fixed ports (overridable) so the config's baseURL, the setup and the spec agree
// without passing state between processes. Chosen away from the dev defaults
// (3100 / 4100) so an E2E run never talks to a developer's running stack.
// Avoid the Fetch standard's "bad ports" (e.g. 4190): Node's fetch and the
// browser both refuse them outright with "bad port".
function port(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${name} must be a port number, got "${raw}"`);
  }
  return value;
}

export const E2E_PORTS = {
  web: port('E2E_WEB_PORT', 3199),
  api: port('E2E_API_PORT', 4199),
  // The stand-in for the POS cloud-api demo routes (e2e/fixtures/demo-cloud-api.ts).
  demo: port('E2E_DEMO_API_PORT', 4198),
};

export const E2E_DATABASE_URL =
  process.env.E2E_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/admin_panel_e2e_test';

export const E2E_OWNER = {
  email: 'vlasnik@e2e.test',
  name: 'E2E Vlasnik',
  password: 'e2e-lozinka-vlasnika-1',
};
