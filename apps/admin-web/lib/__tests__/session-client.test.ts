import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { onUnauthorized, scheduleRefresh, setNavigatorForTests } from '../session-client';

let navigate: ReturnType<typeof vi.fn>;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  navigate = vi.fn();
  setNavigatorForTests(navigate);
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('onUnauthorized', () => {
  it('navigates to /login with next exactly once however often it is called', () => {
    window.history.pushState({}, '', '/clients?page=2');
    onUnauthorized();
    onUnauthorized();
    onUnauthorized();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith('/login?next=%2Fclients%3Fpage%3D2');
  });
});

describe('scheduleRefresh', () => {
  const soon = () => new Date(Date.now() + 10 * 60_000).toISOString();

  it('does nothing while more than 30 minutes remain', async () => {
    await scheduleRefresh(new Date(Date.now() + 45 * 60_000).toISOString());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shares one in-flight refresh between concurrent triggers', async () => {
    let resolve!: (r: Response) => void;
    fetchMock.mockReturnValue(new Promise<Response>((r) => (resolve = r)));
    const a = scheduleRefresh(soon());
    const b = scheduleRefresh(soon());
    expect(a).toBe(b);
    resolve(new Response(JSON.stringify({ expiresAt: 'e', absoluteExpiresAt: 'a' }), { status: 200 }));
    expect(await a).toEqual({ expiresAt: 'e', absoluteExpiresAt: 'a' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/auth/refresh');
    expect(fetchMock.mock.calls[0][1].headers['X-Admin-Web']).toBe('1');
  });

  it('redirects to login once when the refresh itself is 401', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 401 }));
    await scheduleRefresh(soon());
    await scheduleRefresh(soon());
    expect(navigate).toHaveBeenCalledTimes(1);
  });
});
