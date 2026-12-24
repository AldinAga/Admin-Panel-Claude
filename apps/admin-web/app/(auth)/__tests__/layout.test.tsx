import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

const replace = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => new URLSearchParams(''),
}));

import AuthLayout from '../layout';
import LoginPage from '../login/page';

beforeEach(() => {
  window.matchMedia = ((q: string) => ({
    matches: false,
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
  Object.defineProperty(window, 'scrollY', { value: 2000, configurable: true });
});
afterEach(() => {
  Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
});

describe('auth route group', () => {
  it('shows exactly one Back to top button on the login page once scrolled', () => {
    const { container } = render(
        <AuthLayout>
          <LoginPage />
        </AuthLayout>
    );
    expect(container.ownerDocument.querySelectorAll('.back-to-top')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Nazad na vrh' })).toBeInTheDocument();
  });

  it('ends the login page with the copyright line, linking Ald1n', () => {
    render(
      <AuthLayout>
        <LoginPage />
      </AuthLayout>
    );
    const footer = screen.getByRole('contentinfo');
    expect(footer.textContent).toBe('Copyright © 2026 Centralni Admin. Webmaster: Ald1n');
    expect(screen.getByRole('link', { name: 'Ald1n' })).toHaveAttribute('href', 'https://ald1n.com/');
    expect(screen.queryByText(/Autor/)).not.toBeInTheDocument();
  });
});
