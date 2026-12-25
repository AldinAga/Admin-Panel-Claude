import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The compose file and the Dockerfiles are read as text (no YAML parser is a dependency here).
const root = join(__dirname, '..', '..', '..');
const read = (...p: string[]): string => readFileSync(join(root, ...p), 'utf8');
const compose = read('infra', 'production', 'docker-compose.yml');

function service(text: string, name: string): string {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l === `  ${name}:`);
  expect({ name, found: start >= 0 }).toEqual({ name, found: true });
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^ {2}\S/.test(l) || /^\S/.test(l));
  return rest.slice(0, end < 0 ? undefined : end).join('\n');
}

describe('admin-mcp in the production compose', () => {
  const block = service(compose, 'admin-mcp');

  it('publishes no port and sits only on the edge network (reaches admin-api and Telegram, cloudflared reaches it)', () => {
    expect(block).not.toMatch(/^\s+ports:/m);
    expect(block).not.toMatch(/network_mode:/);
    const nets = block.split('\n').filter((l) => /^ {6}[\w-]+:/.test(l)).map((l) => l.trim().split(':')[0]);
    const afterNetworks = block.slice(block.indexOf('networks:'));
    expect(afterNetworks).toMatch(/^\s+edge:/m);
    expect(afterNetworks).not.toMatch(/^\s+(data|egress):/m);
    expect(nets).toContain('edge');
  });

  it('does not inherit the shared app settings: no database, no signing keys volume, no app.env', () => {
    expect(block).not.toMatch(/<<:\s*\*app\b/);
    expect(block).not.toMatch(/DATABASE_URL|SIGNING_KEYS_DIR|APP_ENV_FILE/);
    expect(block).toMatch(/<<: \[\*hardening, \*logging\]/);
  });

  it('points at admin-api inside the network and takes its own env file', () => {
    expect(block).toMatch(/ADMIN_API_URL: http:\/\/admin-api:4100/);
    expect(block).toMatch(/env_file: \$\{MCP_ENV_FILE:-\/volume1\/docker\/admin-prod\/mcp\.env\}/);
    expect(block).toMatch(/user: '1000:1000'/);
  });

  it('mounts only the read-only directories of the POS restaurant list and the hotel list, and no secret value goes in the block', () => {
    const mounts = block.split('\n').filter((l) => /^\s+- .*:\/.*/.test(l) && !/\bnetworks\b/.test(l));
    expect(block).toMatch(/volumes:/);
    expect(mounts).toHaveLength(2);
    expect(mounts[0]).toMatch(/:\/run\/pos:ro\s*$/);
    expect(mounts[1]).toMatch(/:\/run\/hotel:ro\s*$/);
    expect(block).not.toMatch(/MCP_POS_UPSTREAMS_FILE|pos-upstreams\.json:|MCP_HOTEL_UPSTREAMS_FILE|hotel-upstreams\.json:/);
    expect(block).not.toMatch(/mk_|"key"/);
  });

  it('holds no secret value', () => {
    expect(block).not.toMatch(/TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID|mk_[A-Za-z0-9]{8}/);
  });

  it('the other services stay off its address and the tunnel does not depend on it', () => {
    expect(compose.match(/172\.30\.98\.13/g)).toHaveLength(1);
    expect(service(compose, 'cloudflared')).not.toMatch(/admin-mcp/);
  });
});

describe('admin-mcp Dockerfile', () => {
  const file = read('apps', 'admin-mcp', 'Dockerfile');

  it('runs as the non-root node user and ships no dev packages', () => {
    expect(file).toMatch(/^USER node$/m);
    expect(file).toMatch(/pnpm install --frozen-lockfile --prod --filter admin-mcp/);
    expect(file).toMatch(/^HEALTHCHECK/m);
  });

  it('copies no whole tree and takes no secret as a build argument', () => {
    expect(file).not.toMatch(/^COPY \. \./m);
    expect(file).not.toMatch(/^ARG\s+\w*(TOKEN|KEY|SECRET|PASSWORD)/im);
  });

  it('the shared production image still finds the admin-mcp importer of the lockfile', () => {
    expect(read('infra', 'production', 'Dockerfile')).toMatch(/^COPY apps\/admin-mcp\/package\.json apps\/admin-mcp\/$/m);
  });
});
