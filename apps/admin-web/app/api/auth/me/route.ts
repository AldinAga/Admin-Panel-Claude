import {
  apiHeaders,
  badApiResponse,
  callApi,
  clearSessionCookies,
  jsonResponse,
  readSessionExpiry,
  readSessionToken,
  relayError,
  unauthorizedResponse,
  withCookies,
} from '@/lib/bff';

export async function GET(request: Request): Promise<Response> {
  const token = readSessionToken(request);
  if (!token) return jsonResponse(401, { code: 'session_invalid', message: 'Sesija je istekla.' });

  // The API's body has no deadline; it comes from the companion cookie. Without
  // it the client could never schedule a refresh, so the session is treated as
  // broken and both cookies are cleared rather than answering a half-useful body.
  const expiresAt = readSessionExpiry(request);
  if (!expiresAt) {
    return withCookies(jsonResponse(401, { code: 'session_invalid', message: 'Sesija je istekla.' }), clearSessionCookies());
  }

  const res = await callApi('/admin/v1/auth/me', { method: 'GET', headers: apiHeaders(request, token) });
  if (res.status === 401) return unauthorizedResponse(res, token);
  if (!res.ok) return relayError(res);
  // A 200 that is not a JSON object (an HTML page from something in front of
  // the API, a truncated body) is the API's fault, not ours: answer the same
  // honest 502 as login/refresh instead of letting the route throw a 500.
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return badApiResponse();
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return badApiResponse();
  return jsonResponse(200, { ...body, expiresAt });
}
