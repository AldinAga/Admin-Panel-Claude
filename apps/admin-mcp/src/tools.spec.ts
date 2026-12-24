import { z } from 'zod';
import { buildPath } from './dispatcher';
import { TOOLS, shapeOf } from './tools';

describe('tool table', () => {
  it('has the expected tools, uniquely named with snake_case names', () => {
    const names = TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.length).toBeGreaterThan(60);
    for (const n of names) expect(n).toMatch(/^[a-z][a-z0-9_]{2,60}$/);
  });

  it('every tool has a title and a description', () => {
    for (const t of TOOLS) {
      expect({ name: t.name, title: t.title.length > 0 }).toEqual({ name: t.name, title: true });
      expect({ name: t.name, desc: t.description.length > 10 }).toEqual({ name: t.name, desc: true });
    }
  });

  it('class follows the HTTP method: GET is read, every write or sensitive tool is not GET', () => {
    for (const t of TOOLS) {
      if (t.method === 'GET') expect({ name: t.name, cls: t.cls }).toEqual({ name: t.name, cls: 'read' });
      if (t.cls !== 'read') expect({ name: t.name, method: t.method === 'GET' }).toEqual({ name: t.name, method: false });
    }
  });

  it('the only non-GET read tool is the rights preview (a read in POST clothing)', () => {
    expect(TOOLS.filter((t) => t.cls === 'read' && t.method !== 'GET').map((t) => t.name)).toEqual(['preview_subscription_rights']);
  });

  it('does not register tools that would hand a password or a long-lived secret to the model', () => {
    const names = TOOLS.map((t) => t.name);
    for (const gone of ['create_operator', 'create_service_token']) expect(names).not.toContain(gone);
    for (const t of TOOLS) {
      expect({ name: t.name, bad: t.method === 'POST' && /^\/operators$/.test(t.path) }).toEqual({ name: t.name, bad: false });
      expect({ name: t.name, bad: t.method === 'POST' && /service-tokens$/.test(t.path) }).toEqual({ name: t.name, bad: false });
      expect({ name: t.name, bad: 'password' in t.fields }).toEqual({ name: t.name, bad: false });
    }
  });

  it('has no tool for API keys or sign-in, whatever the path', () => {
    for (const t of TOOLS) {
      expect({ name: t.name, bad: /api-keys|\/auth(\/|$)/i.test(t.path) }).toEqual({ name: t.name, bad: false });
      expect({ name: t.name, bad: /api[_-]?key|login/i.test(t.name) }).toEqual({ name: t.name, bad: false });
    }
  });

  it('every route lives under /admin/v1 once built, with every path parameter an input', () => {
    for (const t of TOOLS) {
      const shape = shapeOf(t);
      const args: Record<string, unknown> = {};
      for (const p of t.pathParams) {
        expect(Object.keys(shape)).toContain(p);
        args[p] = '0b7e6a3c-1111-4222-8333-444455556666';
      }
      expect(buildPath(t, args).startsWith('/admin/v1/')).toBe(true);
    }
  });

  it('sensitive tools take confirm_token, others do not; totp only where the API asks for it', () => {
    for (const t of TOOLS) {
      const keys = Object.keys(shapeOf(t));
      expect({ name: t.name, has: keys.includes('confirm_token') }).toEqual({ name: t.name, has: t.cls === 'sensitive' });
      expect({ name: t.name, has: keys.includes('totp') }).toEqual({ name: t.name, has: t.totp });
    }
  });

  it('the routes that demand a fresh TOTP today still do, and all of them are sensitive', () => {
    const mustHaveTotp = [
      'discard_outbox_event',
      'issue_owner_invite',
      'revoke_installation',
      'revoke_service_token',
      'rotate_signing_key',
      'revoke_signing_key',
      'update_operator',
      'void_invoice',
      'create_credit_note',
      'reverse_payment',
    ];
    for (const n of mustHaveTotp) {
      const t = TOOLS.find((x) => x.name === n);
      expect({ n, totp: t?.totp, cls: t?.cls }).toEqual({ n, totp: true, cls: 'sensitive' });
    }
  });

  it('money, price, status, period, discount, revoke and operator tools are sensitive', () => {
    const sensitive = ['update_plan', 'create_plan', 'set_subscription_status', 'extend_period', 'set_subscription_discount', 'update_subscription', 'revoke_installation', 'create_payment', 'create_invoice', 'update_operator'];
    for (const n of sensitive) expect({ n, cls: TOOLS.find((t) => t.name === n)?.cls }).toEqual({ n, cls: 'sensitive' });
  });

  it('release targets and installation channel are sensitive and carry destructiveHint through confirmation', () => {
    for (const n of ['set_release_target', 'clear_release_target', 'set_installation_channel']) {
      const t = TOOLS.find((x) => x.name === n)!;
      expect({ n, cls: t.cls }).toEqual({ n, cls: 'sensitive' });
      expect(Object.keys(shapeOf(t))).toContain('confirm_token');
    }
  });

  it('only these tools stay write (no confirmation)', () => {
    expect(TOOLS.filter((t) => t.cls === 'write').map((t) => t.name).sort()).toEqual(['create_bank_import', 'create_product', 'send_test_alert'].sort());
  });

  it('clients and bank-line ignore are sensitive, like the API key scopes', () => {
    for (const n of ['create_client', 'update_client', 'ignore_bank_line']) {
      expect({ n, cls: TOOLS.find((t) => t.name === n)?.cls }).toEqual({ n, cls: 'sensitive' });
    }
  });

  it('counts by class', () => {
    const by = (c: string) => TOOLS.filter((t) => t.cls === c).length;
    expect({ all: TOOLS.length, read: by('read'), write: by('write'), sensitive: by('sensitive') }).toEqual({ all: 74, read: 40, write: 3, sensitive: 31 });
  });

  it('list tools bound their page size', () => {
    for (const t of TOOLS.filter((x) => x.list)) {
      const shape = z.object(shapeOf(t));
      expect(shape.safeParse({ ...Object.fromEntries(t.pathParams.map((p) => [p, 'abc'])), limit: 51 }).success).toBe(false);
      expect(shape.safeParse({ ...Object.fromEntries(t.pathParams.map((p) => [p, 'abc'])), limit: 50 }).success).toBe(true);
    }
  });

  it('path parameters cannot climb out of the route', () => {
    const t = TOOLS.find((x) => x.name === 'get_client')!;
    const shape = z.object(shapeOf(t));
    for (const bad of ['../api-keys', '..', '.', 'a/b', 'a%2Fb', '', 'x'.repeat(200)]) {
      expect({ bad, ok: shape.safeParse({ id: bad }).success }).toEqual({ bad, ok: false });
    }
    expect(() => buildPath(t, { id: '../api-keys' })).toThrow();
  });
});
