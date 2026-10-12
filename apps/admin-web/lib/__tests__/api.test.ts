import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { api, ApiError } from '@/lib/api';
import { setNavigatorForTests } from '@/lib/session-client';

const schema = z.object({ id: z.string() });

function res(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

let fetchMock: ReturnType<typeof vi.fn>;
let navigate: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  navigate = vi.fn();
  setNavigatorForTests(navigate);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('api', () => {
  it('calls the BFF with the CSRF header and parses the response', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { id: 'x' }));
    const out = await api('POST', 'clients', { body: { name: 'A' }, totp: '123456', schema });
    expect(out).toEqual({ id: 'x' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/admin/clients');
    expect(init.method).toBe('POST');
    expect(init.headers['X-Admin-Web']).toBe('1');
    expect(init.headers['X-TOTP']).toBe('123456');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(init.body).toBe(JSON.stringify({ name: 'A' }));
  });

  it('does not send Content-Type or X-TOTP when there is no body or code', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { id: 'x' }));
    await api('GET', '/clients', { schema });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/admin/clients');
    expect(init.headers['Content-Type']).toBeUndefined();
    expect(init.headers['X-TOTP']).toBeUndefined();
  });

  it('throws ApiError carrying status, code and message from the body', async () => {
    fetchMock.mockResolvedValueOnce(res(409, { code: 'module_dependency', message: 'Zavisnost modula.' }));
    const err = await api('PATCH', 'subscriptions/1', { schema }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 409, code: 'module_dependency', message: 'Zavisnost modula.' });
  });

  it('throws ApiError with a fallback when the error body is not JSON', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>', { status: 502 }));
    const err = await api('GET', 'clients', { schema }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(502);
    expect(err.message.length).toBeGreaterThan(0);
  });

  it('throws when a 2xx response does not match the schema', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { id: 5 }));
    await expect(api('GET', 'clients', { schema })).rejects.toThrow();
  });

  it('accepts an empty 204 with a void schema', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(api('DELETE', 'x', { schema: z.void() })).resolves.toBeUndefined();
  });

  describe('401 contract', () => {
    it('retries exactly once on session_superseded and returns the second result', async () => {
      fetchMock
        .mockResolvedValueOnce(res(401, { code: 'session_superseded', message: 'x' }))
        .mockResolvedValueOnce(res(200, { id: 'y' }));
      await expect(api('GET', 'clients', { schema })).resolves.toEqual({ id: 'y' });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(navigate).not.toHaveBeenCalled();
    });

    it('does not retry a second time and logs out when the retry is superseded again', async () => {
      fetchMock.mockImplementation(async () => res(401, { code: 'session_superseded', message: 'x' }));
      await expect(api('GET', 'clients', { schema })).rejects.toBeInstanceOf(ApiError);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(navigate).toHaveBeenCalledTimes(1);
    });

    it('calls onUnauthorized and throws on session_invalid, without retrying', async () => {
      fetchMock.mockResolvedValueOnce(res(401, { code: 'session_invalid', message: 'Sesija je istekla.' }));
      await expect(api('GET', 'clients', { schema })).rejects.toMatchObject({ status: 401, code: 'session_invalid' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(navigate).toHaveBeenCalledTimes(1);
    });

    it('only throws on totp_required: no redirect, no retry', async () => {
      fetchMock.mockResolvedValueOnce(res(401, { code: 'totp_required', message: 'Unesite kod.' }));
      await expect(api('POST', 'x', { schema })).rejects.toMatchObject({ code: 'totp_required' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(navigate).not.toHaveBeenCalled();
    });
  });
});
