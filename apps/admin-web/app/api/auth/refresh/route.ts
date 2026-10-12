import {
  apiHeaders,
  badApiResponse,
  readApiSession,
  callApi,
  jsonResponse,
  markSuperseded,
  unmarkSuperseded,
  readSessionToken,
  rejectCsrf,
  sessionSetCookies,
  withCookies,
  unauthorizedResponse,
  relayError,
} from '@/lib/bff';

export async function POST(request: Request): Promise<Response> {
  const blocked = rejectCsrf(request);
  if (blocked) return blocked;

  const token = readSessionToken(request);
  if (!token) return jsonResponse(401, { code: 'session_invalid', message: 'Sesija je istekla.' });

  // The API kills the old token the moment it accepts the refresh, before its
  // answer gets back here. Marking it superseded only after the answer left a
  // window in which a parallel request's 401 for the old token cleared the
  // cookie we were about to set. So the mark is tentative: set before the
  // call, undone on every failure path (see lib/bff.ts). `addedMark` keeps a
  // failed second refresh from erasing the mark of an earlier successful one.
  const addedMark = markSuperseded(token);
  const undo = () => {
    if (addedMark) unmarkSuperseded(token);
  };

  const res = await callApi('/admin/v1/auth/refresh', { method: 'POST', headers: apiHeaders(request, token) });
  if (res.status === 401) {
    // Undo first: with the mark in place this genuine session failure would be
    // relayed as `session_superseded` and the dead cookie kept.
    undo();
    return unauthorizedResponse(res, token);
  }
  if (res.status !== 200) {
    undo();
    return relayError(res);
  }

  const session = await readApiSession(res);
  if (!session) {
    undo();
    return badApiResponse();
  }
  return withCookies(
    jsonResponse(200, { expiresAt: session.expiresAt, absoluteExpiresAt: session.absoluteExpiresAt }),
    sessionSetCookies(session),
  );
}
