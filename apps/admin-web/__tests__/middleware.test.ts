// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from '../middleware';

describe('middleware', () => {
  it('redirects a cookie-less page request to /login with next', () => {
    const res = middleware(new NextRequest('http://localhost:3100/clients?page=2'));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('http://localhost:3100/login?next=%2Fclients%3Fpage%3D2');
  });

  it('lets /login through without a cookie', () => {
    const res = middleware(new NextRequest('http://localhost:3100/login'));
    expect(res.headers.get('location')).toBeNull();
  });

  it('lets a request with the session cookie through', () => {
    const res = middleware(new NextRequest('http://localhost:3100/clients', { headers: { cookie: 'ap_session=T' } }));
    expect(res.headers.get('location')).toBeNull();
  });
});
