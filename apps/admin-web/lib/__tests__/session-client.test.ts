import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { onUnauthorized, scheduleRefresh, setNavigatorForTests, shouldLogOut } from '../session-client';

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
    fetchMock.mockImplementation(async () => new Response('{"code":"session_invalid"}', { status: 401 }));
    await scheduleRefresh(soon());
    await scheduleRefresh(soon());
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('does not log out when the refresh 401 is session_superseded (another refresh already won)', async () => {
    fetchMock.mockResolvedValue(new Response('{"code":"session_superseded"}', { status: 401 }));
    expect(await scheduleRefresh(soon())).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('shouldLogOut', () => {
  it('is true only for session_invalid; session_superseded means retry once, other 401s are not session failures', () => {
    expect(shouldLogOut('session_invalid')).toBe(true);
    expect(shouldLogOut('session_superseded')).toBe(false);
    expect(shouldLogOut('totp_required')).toBe(false);
    expect(shouldLogOut(undefined)).toBe(false);
  });
});
