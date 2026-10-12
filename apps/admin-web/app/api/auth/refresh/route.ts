import {
  apiHeaders,
  badApiResponse,
  readApiSession,
  callApi,
  jsonResponse,
  markSuperseded,
  readSessionToken,
  rejectCsrf,
  sessionSetCookie,
  unauthorizedResponse,
  relayError,
} from '@/lib/bff';

export async function POST(request: Request): Promise<Response> {
  const blocked = rejectCsrf(request);
  if (blocked) return blocked;

  const token = readSessionToken(request);
  if (!token) return jsonResponse(401, { code: 'session_invalid', message: 'Sesija je istekla.' });

  const res = await callApi('/admin/v1/auth/refresh', { method: 'POST', headers: apiHeaders(request, token) });
  if (res.status === 401) return unauthorizedResponse(res, token);
  if (res.status !== 200) return relayError(res);

  const session = await readApiSession(res);
  if (!session) return badApiResponse();
  // The API killed the old token at once; remember that so a late 401 for it
  // does not clear the cookie we are about to set (see lib/bff.ts).
  markSuperseded(token);
  return jsonResponse(
    200,
    { expiresAt: session.expiresAt, absoluteExpiresAt: session.absoluteExpiresAt },
    { 'Set-Cookie': sessionSetCookie(session.token, session.absoluteExpiresAt) },
  );
}
