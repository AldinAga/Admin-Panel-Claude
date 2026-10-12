import { NextResponse, type NextRequest } from 'next/server';

const SESSION_COOKIE = 'ap_session';

/**
 * Cheap gate for pages: no cookie means no session, so go to /login and come
 * back afterwards. It does not validate the token (the API does, on every
 * call); it only avoids rendering the shell for someone who is plainly signed out.
 */
export function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  if (pathname === '/login' || request.cookies.get(SESSION_COOKIE)?.value) return NextResponse.next();
  const url = request.nextUrl.clone();
  url.pathname = '/login';
  url.search = `?next=${encodeURIComponent(pathname + search)}`;
  return NextResponse.redirect(url);
}

export const config = {
  // API routes answer 401 themselves; assets are public.
  matcher: ['/((?!api/|_next/|favicon.ico).*)'],
};
