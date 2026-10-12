// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as login } from '../auth/login/route';
import { POST as logout } from '../auth/logout/route';
import { POST as refresh } from '../auth/refresh/route';
import { GET as me } from '../auth/me/route';
import { GET as proxyGet, POST as proxyPost } from '../admin/[...path]/route';
import { resetSupersededForTests } from '@/lib/bff';

const EXP = new Date(Date.now() + 3_600_000).toISOString();
const ORIGIN = 'http://localhost:3100';
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function req(path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Request(`${ORIGIN}${path}`, {
    method: init.method ?? 'GET',
    headers: init.headers,
    body: init.body,
  });
}
const mutating = (extra: Record<string, string> = {}) => ({
  'x-admin-web': '1',
  origin: ORIGIN,
  'content-type': 'application/json',
  ...extra,
});
const ctx = (...path: string[]) => ({ params: Promise.resolve({ path }) });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  resetSupersededForTests();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const setCookies = (res: Response) => res.headers.getSetCookie();

describe('login', () => {
  it('sets an httpOnly cookie and keeps the token out of the body', async () => {
    const abs = new Date(Date.now() + 3600_000).toISOString();
    fetchMock.mockResolvedValue(json(200, { token: 'T-secret', expiresAt: EXP, absoluteExpiresAt: abs }));
    const res = await login(req('/api/auth/login', { method: 'POST', headers: mutating(), body: '{"email":"a"}' }));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('T-secret');
    expect(JSON.parse(text)).toEqual({ expiresAt: EXP, absoluteExpiresAt: abs });
    const [cookie] = setCookies(res);
    expect(cookie).toMatch(/^ap_session=T-secret;/);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Path=/');
    const maxAge = Number(/Max-Age=(\d+)/.exec(cookie)![1]);
    expect(maxAge).toBeGreaterThan(3590);
    expect(maxAge).toBeLessThanOrEqual(3600);
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:4100/admin/v1/auth/login');
  });

  it('relays API errors with the same status and no cookie', async () => {
    fetchMock.mockResolvedValue(json(401, { code: 'invalid_credentials', message: 'Pogrešni podaci.' }));
    const res = await login(req('/api/auth/login', { method: 'POST', headers: mutating(), body: '{}' }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: 'invalid_credentials', message: 'Pogrešni podaci.' });
    expect(setCookies(res)).toEqual([]);
  });

  it('adds Secure in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    fetchMock.mockResolvedValue(json(200, { token: 't', expiresAt: EXP, absoluteExpiresAt: new Date(Date.now() + 5000).toISOString() }));
    const res = await login(req('/api/auth/login', { method: 'POST', headers: mutating(), body: '{}' }));
    expect(setCookies(res)[0]).toContain('Secure');
    vi.unstubAllEnvs();
  });

  describe('ADMIN_WEB_INSECURE_COOKIES (staging over plain HTTP)', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });
    const cookiesFor = async () => {
      fetchMock.mockResolvedValue(json(200, { token: 't', expiresAt: EXP, absoluteExpiresAt: new Date(Date.now() + 5000).toISOString() }));
      return setCookies(await login(req('/api/auth/login', { method: 'POST', headers: mutating(), body: '{}' })));
    };

    it('=1 drops Secure from both session cookies in production, keeping the other attributes', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('ADMIN_WEB_INSECURE_COOKIES', '1');
      const cookies = await cookiesFor();
      expect(cookies).toHaveLength(2);
      for (const c of cookies) {
        expect(c).not.toContain('Secure');
        expect(c).toContain('HttpOnly');
        expect(c).toContain('SameSite=Strict');
      }
    });

    it('any other value keeps Secure in production', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      for (const value of ['0', 'true', '']) {
        vi.stubEnv('ADMIN_WEB_INSECURE_COOKIES', value);
        for (const c of await cookiesFor()) expect(c).toContain('Secure');
      }
    });

    it('also applies to the cookie-clearing logout response', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('ADMIN_WEB_INSECURE_COOKIES', '1');
      fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
      const res = await logout(req('/api/auth/logout', { method: 'POST', headers: mutating({ cookie: 'ap_session=T' }) }));
      const cleared = setCookies(res);
      expect(cleared.length).toBeGreaterThan(0);
      for (const c of cleared) expect(c).not.toContain('Secure');
    });
  });
});

describe('malformed API session responses', () => {
  const post = (h: (r: Request) => Promise<Response>, p: string, cookie?: string) =>
    h(req(p, { method: 'POST', headers: mutating(cookie ? { cookie } : {}), body: '{}' }));
  const future = () => new Date(Date.now() + 9e6).toISOString();

  it('answers 502 and sets no cookie when a 200 has no string token (login and refresh)', async () => {
    fetchMock.mockResolvedValue(json(200, { expiresAt: EXP, absoluteExpiresAt: future() }));
    for (const res of [await post(login, '/api/auth/login'), await post(refresh, '/api/auth/refresh', 'ap_session=T')]) {
      expect(res.status).toBe(502);
      expect(setCookies(res)).toEqual([]);
    }
  });

  it('refuses a token that is not cookie-safe (header injection) with 502', async () => {
    for (const token of ['a;b', 'a b', 'a\r\nSet-Cookie: x=y', 'é', '']) {
      fetchMock.mockResolvedValueOnce(json(200, { token, expiresAt: EXP, absoluteExpiresAt: future() }));
      const res = await post(login, '/api/auth/login');
      expect(res.status).toBe(502);
      expect(setCookies(res)).toEqual([]);
    }
  });

  it('does not mark the old token superseded when the refresh body is malformed', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { expiresAt: EXP, absoluteExpiresAt: future() }));
    await post(refresh, '/api/auth/refresh', 'ap_session=T1');
    fetchMock.mockResolvedValueOnce(json(401, { code: 'session_invalid', message: 'x' }));
    const res = await proxyGet(req('/api/admin/clients', { headers: { cookie: 'ap_session=T1' } }), ctx('clients'));
    expect(setCookies(res)[0]).toMatch(/Max-Age=0/);
  });
});

describe('proxy', () => {
  it('sets Authorization from the cookie, drops the inbound one, and forwards only allowed headers', async () => {
    fetchMock.mockResolvedValue(json(200, { ok: 1 }));
    await proxyPost(
      req('/api/admin/installations/abc/revoke?x=1', {
        method: 'POST',
        headers: mutating({
          cookie: 'ap_session=COOKIE-TOKEN',
          authorization: 'Bearer ATTACKER',
          'x-totp': '123456',
          'x-evil': 'yes',
        }),
        body: '{"reason":"r"}',
      }),
      ctx('installations', 'abc', 'revoke'),
    );
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:4100/admin/v1/installations/abc/revoke?x=1');
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{"reason":"r"}');
    const h = init.headers as Headers;
    expect(h.get('authorization')).toBe('Bearer COOKIE-TOKEN');
    expect(h.get('x-totp')).toBe('123456');
    expect(h.get('content-type')).toBe('application/json');
    expect(h.get('x-evil')).toBeNull();
    expect(h.get('cookie')).toBeNull();
  });

  it('forwards the single socket-derived X-Forwarded-For value as is', async () => {
    fetchMock.mockResolvedValue(json(200, {}));
    // server.js strips browser-sent values, so what arrives is the one Next filled from the socket.
    await proxyGet(
      req('/api/admin/clients', { headers: { cookie: 'ap_session=T', 'x-forwarded-for': '203.0.113.9' } }),
      ctx('clients'),
    );
    const h = fetchMock.mock.calls[0][1].headers as Headers;
    expect(h.get('x-forwarded-for')).toBe('203.0.113.9');
  });

  it('does not fall back to x-real-ip, which a browser can set', async () => {
    fetchMock.mockResolvedValue(json(200, {}));
    await proxyGet(
      req('/api/admin/clients', { headers: { cookie: 'ap_session=T', 'x-real-ip': '6.6.6.6' } }),
      ctx('clients'),
    );
    const h = fetchMock.mock.calls[0][1].headers as Headers;
    expect(h.get('x-forwarded-for')).toBeNull();
    expect(h.get('x-real-ip')).toBeNull();
  });

  it('sends no X-Forwarded-For when the BFF sees no address', async () => {
    fetchMock.mockResolvedValue(json(200, {}));
    await proxyGet(req('/api/admin/clients', { headers: { cookie: 'ap_session=T' } }), ctx('clients'));
    expect((fetchMock.mock.calls[0][1].headers as Headers).get('x-forwarded-for')).toBeNull();
  });

  it('404s auth/* paths without calling the API, so a raw token can never reach the browser', async () => {
    for (const p of [['auth', 'refresh'], ['auth', 'login'], ['auth'], ['Auth', 'me']]) {
      const res = await proxyPost(
        req('/api/admin/' + p.join('/'), { method: 'POST', headers: mutating({ cookie: 'ap_session=T' }), body: '{}' }),
        ctx(...p),
      );
      expect(res.status).toBe(404);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects dot segments (fetch would normalise them out of /admin/v1) without calling the API', async () => {
    for (const p of [['..', 'x'], ['clients', '..', '..', 'health'], ['.', 'clients'], ['%2e%2e', 'x'], ['a/b']]) {
      const res = await proxyGet(req('/api/admin/x', { headers: { cookie: 'ap_session=T' } }), ctx(...p));
      expect([400, 404]).toContain(res.status);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the cookie on a 401 that is not a session failure (wrong TOTP)', async () => {
    fetchMock.mockResolvedValue(json(401, { code: 'totp_required', message: 'Unesite kod.' }));
    const res = await proxyPost(
      req('/api/admin/products/1/service-tokens', {
        method: 'POST',
        headers: mutating({ cookie: 'ap_session=CURRENT', 'x-totp': '000000' }),
        body: '{}',
      }),
      ctx('products', '1', 'service-tokens'),
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: 'totp_required', message: 'Unesite kod.' });
    expect(setCookies(res)).toEqual([]);
  });

  it('refuses a POST without X-Admin-Web, or with a foreign Origin, before calling the API', async () => {
    const noHeader = await proxyPost(
      req('/api/admin/clients', { method: 'POST', headers: { cookie: 'ap_session=T', origin: ORIGIN }, body: '{}' }),
      ctx('clients'),
    );
    const foreign = await proxyPost(
      req('/api/admin/clients', {
        method: 'POST',
        headers: mutating({ cookie: 'ap_session=T', origin: 'https://evil.example' }),
        body: '{}',
      }),
      ctx('clients'),
    );
    const noOrigin = await proxyPost(
      req('/api/admin/clients', { method: 'POST', headers: { cookie: 'ap_session=T', 'x-admin-web': '1' }, body: '{}' }),
      ctx('clients'),
    );
    for (const res of [noHeader, foreign, noOrigin]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'csrf_rejected' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Behind server.js, Next hands route handlers a request.url on localhost:3000 whatever address the
  // browser used; the Host header is what the browser actually connected to.
  const behindCustomServer = (headers: Record<string, string>) =>
    new Request('http://localhost:3000/api/admin/clients', { method: 'POST', headers: { cookie: 'ap_session=T', ...headers }, body: '{}' });

  it('accepts a same-origin POST judged by the Host header, not by request.url', async () => {
    fetchMock.mockResolvedValue(json(201, { id: 'c1' }));
    const res = await proxyPost(
      behindCustomServer({ host: '192.168.1.199:3100', origin: 'http://192.168.1.199:3100', 'x-admin-web': '1', 'content-type': 'application/json' }),
      ctx('clients'),
    );
    expect(res.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a matching Origin and Host without X-Admin-Web, before calling the API', async () => {
    const res = await proxyPost(
      behindCustomServer({ host: '192.168.1.199:3100', origin: 'http://192.168.1.199:3100', 'content-type': 'application/json' }),
      ctx('clients'),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'csrf_rejected' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Deliberate: only the host is compared. TLS may end at a proxy in front of the app, so the browser's
  // https Origin meets a plain-HTTP hop; a different scheme on the same host is not a cross-site request.
  it('matches Origin and Host regardless of scheme (intentional)', async () => {
    fetchMock.mockResolvedValue(json(201, { id: 'c1' }));
    const res = await proxyPost(
      behindCustomServer({ host: 'admin.example', origin: 'https://admin.example', 'x-admin-web': '1', 'content-type': 'application/json' }),
      ctx('clients'),
    );
    expect(res.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses an Origin that differs from the Host header, or an opaque one', async () => {
    for (const origin of ['http://localhost:3000', 'https://evil.example', 'null']) {
      const res = await proxyPost(
        behindCustomServer({ host: '192.168.1.199:3100', origin, 'x-admin-web': '1', 'content-type': 'application/json' }),
        ctx('clients'),
      );
      expect(res.status).toBe(403);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns 401 without calling the API when there is no cookie', async () => {
    const res = await proxyGet(req('/api/admin/clients'), ctx('clients'));
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('clears the cookie on a 401 for a current token', async () => {
    fetchMock.mockResolvedValue(json(401, { code: 'session_invalid', message: 'Istekla.' }));
    const res = await proxyGet(req('/api/admin/clients', { headers: { cookie: 'ap_session=CURRENT' } }), ctx('clients'));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: 'session_invalid', message: 'Istekla.' });
    expect(setCookies(res)[0]).toMatch(/^ap_session=;.*Max-Age=0/);
  });

  it('leaves the cookie alone on a 401 for a token a refresh already replaced', async () => {
    // 1) refresh swaps T1 -> T2
    fetchMock.mockResolvedValueOnce(
      json(200, { token: 'T2', expiresAt: EXP, absoluteExpiresAt: new Date(Date.now() + 9e6).toISOString() }),
    );
    const r = await refresh(req('/api/auth/refresh', { method: 'POST', headers: mutating({ cookie: 'ap_session=T1' }) }));
    expect(setCookies(r)[0]).toMatch(/^ap_session=T2;/);
    // 2) the late request that left with T1 comes back 401
    fetchMock.mockResolvedValueOnce(json(401, { code: 'session_invalid', message: 'x' }));
    const late = await proxyGet(req('/api/admin/clients', { headers: { cookie: 'ap_session=T1' } }), ctx('clients'));
    expect(late.status).toBe(401);
    expect((await late.json()).code).toBe('session_superseded');
    expect(setCookies(late)).toEqual([]);
    // 3) a 401 for the new token still clears
    fetchMock.mockResolvedValueOnce(json(401, { code: 'session_invalid', message: 'x' }));
    const current = await proxyGet(req('/api/admin/clients', { headers: { cookie: 'ap_session=T2' } }), ctx('clients'));
    expect(setCookies(current)[0]).toMatch(/Max-Age=0/);
  });

  it('treats the old token as superseded while its refresh is still in flight', async () => {
    // The API kills T1 the moment it accepts the refresh, before its answer
    // reaches the BFF; a request that left with T1 can 401 in that window.
    let answer!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)));
    const pending = refresh(req('/api/auth/refresh', { method: 'POST', headers: mutating({ cookie: 'ap_session=T1' }) }));
    fetchMock.mockResolvedValueOnce(json(401, { code: 'session_invalid', message: 'x' }));
    const late = await proxyGet(req('/api/admin/clients', { headers: { cookie: 'ap_session=T1' } }), ctx('clients'));
    expect((await late.json()).code).toBe('session_superseded');
    expect(setCookies(late)).toEqual([]);
    answer(json(200, { token: 'T2', expiresAt: EXP, absoluteExpiresAt: new Date(Date.now() + 9e6).toISOString() }));
    expect((await pending).status).toBe(200);
  });

  it.each([
    ['a 500', () => Promise.resolve(json(500, { code: 'internal', message: 'x' }))],
    ['a network failure', () => Promise.reject(new Error('down'))],
    ['a malformed 200', () => Promise.resolve(json(200, { expiresAt: EXP }))],
  ])('un-marks the old token when the refresh fails with %s', async (_label, outcome) => {
    fetchMock.mockImplementationOnce(outcome);
    const r = await refresh(req('/api/auth/refresh', { method: 'POST', headers: mutating({ cookie: 'ap_session=T1' }) }));
    expect(r.status).not.toBe(200);
    fetchMock.mockResolvedValueOnce(json(401, { code: 'session_invalid', message: 'x' }));
    const late = await proxyGet(req('/api/admin/clients', { headers: { cookie: 'ap_session=T1' } }), ctx('clients'));
    expect((await late.json()).code).toBe('session_invalid');
    expect(setCookies(late)[0]).toMatch(/Max-Age=0/);
  });

  it('clears the cookie when the refresh itself is refused with session_invalid', async () => {
    fetchMock.mockResolvedValueOnce(json(401, { code: 'session_invalid', message: 'x' }));
    const r = await refresh(req('/api/auth/refresh', { method: 'POST', headers: mutating({ cookie: 'ap_session=T1' }) }));
    expect((await r.json()).code).toBe('session_invalid');
    expect(setCookies(r)[0]).toMatch(/Max-Age=0/);
  });

  it('a failed refresh does not un-mark a token an earlier refresh really replaced', async () => {
    fetchMock.mockResolvedValueOnce(
      json(200, { token: 'T2', expiresAt: EXP, absoluteExpiresAt: new Date(Date.now() + 9e6).toISOString() }),
    );
    await refresh(req('/api/auth/refresh', { method: 'POST', headers: mutating({ cookie: 'ap_session=T1' }) }));
    fetchMock.mockResolvedValueOnce(json(500, { code: 'internal', message: 'x' }));
    await refresh(req('/api/auth/refresh', { method: 'POST', headers: mutating({ cookie: 'ap_session=T1' }) }));
    fetchMock.mockResolvedValueOnce(json(401, { code: 'session_invalid', message: 'x' }));
    const late = await proxyGet(req('/api/admin/clients', { headers: { cookie: 'ap_session=T1' } }), ctx('clients'));
    expect((await late.json()).code).toBe('session_superseded');
  });

  it('passes the API status and body through', async () => {
    fetchMock.mockResolvedValue(json(409, { code: 'already_revoked', message: 'm' }));
    const res = await proxyGet(req('/api/admin/x', { headers: { cookie: 'ap_session=T' } }), ctx('x'));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: 'already_revoked', message: 'm' });
  });
});

describe('logout', () => {
  it('clears the cookie even when the API answers 500', async () => {
    fetchMock.mockResolvedValue(json(500, { code: 'internal', message: 'x' }));
    const res = await logout(req('/api/auth/logout', { method: 'POST', headers: mutating({ cookie: 'ap_session=T' }) }));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(setCookies(res)[0]).toMatch(/^ap_session=;.*Max-Age=0/);
  });

  it('clears the cookie even when the API is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('down'));
    const res = await logout(req('/api/auth/logout', { method: 'POST', headers: mutating({ cookie: 'ap_session=T' }) }));
    expect(setCookies(res)[0]).toMatch(/Max-Age=0/);
  });
});

describe('me', () => {
  const withExp = (exp: string = EXP) => ({ cookie: `ap_session=T; ap_session_exp=${exp}` });

  it('forwards the cookie token as Authorization and adds expiresAt from the companion cookie', async () => {
    fetchMock.mockResolvedValue(json(200, { id: '1' }));
    const res = await me(req('/api/auth/me', { headers: withExp() }));
    expect(await res.json()).toEqual({ id: '1', expiresAt: EXP });
    expect((fetchMock.mock.calls[0][1].headers as Headers).get('authorization')).toBe('Bearer T');
  });

  it('answers an honest 502 (not an unhandled 500) when the API sends a non-JSON 200', async () => {
    fetchMock.mockResolvedValue(new Response('<html>proxy page</html>', { status: 200 }));
    const res = await me(req('/api/auth/me', { headers: withExp() }));
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('api_invalid_response');
  });

  it('answers 401 session_invalid and clears both cookies when the companion cookie is missing or not a date', async () => {
    for (const headers of [{ cookie: 'ap_session=T' }, withExp('garbage')]) {
      const res = await me(req('/api/auth/me', { headers }));
      expect(res.status).toBe(401);
      expect((await res.json()).code).toBe('session_invalid');
      const cookies = setCookies(res);
      expect(cookies.some((c) => /^ap_session=;.*Max-Age=0/.test(c))).toBe(true);
      expect(cookies.some((c) => /^ap_session_exp=;.*Max-Age=0/.test(c))).toBe(true);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('companion expiry cookie', () => {
  it('login and refresh set ap_session_exp with the same attributes and Max-Age as ap_session', async () => {
    const abs = new Date(Date.now() + 3600_000).toISOString();
    for (const [handler, path, cookie] of [
      [login, '/api/auth/login', undefined],
      [refresh, '/api/auth/refresh', 'ap_session=T1'],
    ] as const) {
      fetchMock.mockResolvedValueOnce(json(200, { token: 'T9', expiresAt: EXP, absoluteExpiresAt: abs }));
      const res = await handler(req(path, { method: 'POST', headers: mutating(cookie ? { cookie } : {}), body: '{}' }));
      const [session, exp] = setCookies(res);
      expect(session).toMatch(/^ap_session=T9;/);
      expect(exp).toMatch(new RegExp(`^ap_session_exp=${EXP};`));
      for (const attr of ['HttpOnly', 'SameSite=Strict', 'Path=/']) expect(exp).toContain(attr);
      expect(/Max-Age=(\d+)/.exec(exp)![1]).toBe(/Max-Age=(\d+)/.exec(session)![1]);
    }
  });

  it('logout clears ap_session_exp too', async () => {
    fetchMock.mockResolvedValue(json(200, {}));
    const res = await logout(req('/api/auth/logout', { method: 'POST', headers: mutating({ cookie: 'ap_session=T' }) }));
    expect(setCookies(res).some((c) => /^ap_session_exp=;.*Max-Age=0/.test(c))).toBe(true);
  });

  it('a proxied session_invalid 401 clears both cookies', async () => {
    fetchMock.mockResolvedValue(json(401, { code: 'session_invalid', message: 'x' }));
    const res = await proxyGet(req('/api/admin/clients', { headers: { cookie: 'ap_session=CURRENT' } }), ctx('clients'));
    expect(setCookies(res).some((c) => /^ap_session_exp=;.*Max-Age=0/.test(c))).toBe(true);
  });

  it('refuses a login/refresh body whose expiresAt is not a date', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { token: 'T', expiresAt: 'nope', absoluteExpiresAt: EXP }));
    const res = await login(req('/api/auth/login', { method: 'POST', headers: mutating(), body: '{}' }));
    expect(res.status).toBe(502);
    expect(setCookies(res)).toEqual([]);
  });
});
