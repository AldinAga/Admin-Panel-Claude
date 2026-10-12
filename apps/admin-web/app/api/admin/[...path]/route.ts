import {
  apiBase,
  apiHeaders,
  jsonResponse,
  readSessionToken,
  rejectCsrf,
  unauthorizedResponse,
} from '@/lib/bff';

type Ctx = { params: Promise<{ path: string[] }> };

/**
 * Generic proxy to `{ADMIN_API_URL}/admin/v1/<path>`. Only Content-Type and
 * X-TOTP are copied from the browser request; Authorization always comes from
 * the cookie, and every other inbound header (including X-Forwarded-For) is
 * dropped.
 */
async function proxy(request: Request, ctx: Ctx): Promise<Response> {
  const blocked = rejectCsrf(request);
  if (blocked) return blocked;

  const token = readSessionToken(request);
  if (!token) return jsonResponse(401, { code: 'session_invalid', message: 'Sesija je istekla.' });

  const { path } = await ctx.params;
  // auth/* has its own handlers that keep the token in the cookie; proxying it
  // would hand a raw { token } to browser JS. Dot segments would let fetch
  // normalise the URL out of /admin/v1, so any odd segment is refused outright.
  if (path.length === 0 || path.some((p) => p === '' || p === '.' || p === '..' || p.includes('/') || p.includes('\\') || p.includes('%'))) {
    return jsonResponse(404, { code: 'not_found', message: 'Nepoznata putanja.' });
  }
  if (path[0]!.toLowerCase() === 'auth') {
    return jsonResponse(404, { code: 'not_found', message: 'Nepoznata putanja.' });
  }
  const url = `${apiBase()}/admin/v1/${path.map(encodeURIComponent).join('/')}${new URL(request.url).search}`;

  const extra: Record<string, string> = {};
  const contentType = request.headers.get('content-type');
  if (contentType) extra['Content-Type'] = contentType;
  const totp = request.headers.get('x-totp');
  if (totp) extra['X-TOTP'] = totp;

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  let res: Response;
  try {
    res = await fetch(url, {
      method: request.method,
      headers: apiHeaders(request, token, extra),
      body: hasBody ? await request.text() : undefined,
      cache: 'no-store',
      redirect: 'manual',
    });
  } catch {
    return jsonResponse(502, { code: 'api_unreachable', message: 'Servis nije dostupan. Pokušajte ponovo.' });
  }

  if (res.status === 401) return unauthorizedResponse(res, token);

  return new Response(res.status === 204 ? null : await res.text(), {
    status: res.status,
    headers: {
      'Content-Type': res.headers.get('content-type') ?? 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

export const GET = proxy;
export const POST = proxy;
export const PATCH = proxy;
export const DELETE = proxy;
