import { describe, expect, it, vi } from 'vitest';

const redirect = vi.fn((to: string) => {
  // next/navigation's redirect() throws to abort rendering; mirror that.
  throw new Error(`NEXT_REDIRECT:${to}`);
});
vi.mock('next/navigation', () => ({ redirect: (to: string) => redirect(to) }));

describe('root page', () => {
  it('redirects the bare address to /dashboard instead of rendering a 404', async () => {
    const { default: RootPage } = await import('../page');
    expect(() => RootPage()).toThrow('NEXT_REDIRECT:/dashboard');
    expect(redirect).toHaveBeenCalledWith('/dashboard');
  });
});
