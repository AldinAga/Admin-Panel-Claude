import { apiHeaders, badApiResponse, callApi, jsonResponse, readApiSession, rejectCsrf, relayError, sessionSetCookie } from '@/lib/bff';

export async function POST(request: Request): Promise<Response> {
  const blocked = rejectCsrf(request);
  if (blocked) return blocked;

  const body = await request.text();
  const res = await callApi('/admin/v1/auth/login', {
    method: 'POST',
    headers: apiHeaders(request, null, { 'Content-Type': 'application/json' }),
    body,
  });
  if (res.status !== 200) return relayError(res);

  const session = await readApiSession(res);
  if (!session) return badApiResponse();
  // The token goes into the cookie only; the body carries deadlines.
  return jsonResponse(
    200,
    { expiresAt: session.expiresAt, absoluteExpiresAt: session.absoluteExpiresAt },
    { 'Set-Cookie': sessionSetCookie(session.token, session.absoluteExpiresAt) },
  );
}
