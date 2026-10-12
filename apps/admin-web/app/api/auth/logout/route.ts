import { apiHeaders, callApi, clearSessionCookie, jsonResponse, readSessionToken, rejectCsrf } from '@/lib/bff';

export async function POST(request: Request): Promise<Response> {
  const blocked = rejectCsrf(request);
  if (blocked) return blocked;

  const token = readSessionToken(request);
  if (token) {
    // Best effort: whatever the API answers (even 500 or unreachable), the
    // browser must lose the cookie, otherwise "log out" would leave the
    // operator signed in locally.
    await callApi('/admin/v1/auth/logout', { method: 'POST', headers: apiHeaders(request, token) });
  }
  return jsonResponse(200, { ok: true }, { 'Set-Cookie': clearSessionCookie() });
}
