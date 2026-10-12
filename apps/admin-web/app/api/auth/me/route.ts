import { apiHeaders, callApi, jsonResponse, readSessionToken, relayError, unauthorizedResponse } from '@/lib/bff';

export async function GET(request: Request): Promise<Response> {
  const token = readSessionToken(request);
  if (!token) return jsonResponse(401, { code: 'session_invalid', message: 'Sesija je istekla.' });

  const res = await callApi('/admin/v1/auth/me', { method: 'GET', headers: apiHeaders(request, token) });
  if (res.status === 401) return unauthorizedResponse(res, token);
  if (!res.ok) return relayError(res);
  return jsonResponse(200, await res.json());
}
