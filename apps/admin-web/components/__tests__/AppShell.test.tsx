import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import AppShell from '@/components/AppShell';

let pathname = '/dashboard';
vi.mock('next/navigation', () => ({ usePathname: () => pathname, useRouter: () => ({ push: vi.fn() }) }));

beforeEach(() => {
  pathname = '/dashboard';
  window.localStorage.clear();
  window.matchMedia = ((q: string) => ({
    matches: false,
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            id: 'o',
            email: 'o@x',
            name: 'Ana Petrović',
            roles: ['owner'],
            permissions: ['client.write'],
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          }),
          { status: 200 }
        )
    )
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderShell() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
        <AppShell>
          <p>sadržaj stranice</p>
        </AppShell>
    </QueryClientProvider>
  );
}
const shell = (c: HTMLElement) => c.querySelector('.shell') as HTMLElement;

describe('AppShell', () => {
  it('has a top app bar holding the brand and the pill navigation, and no glass backdrop', () => {
    const { container } = renderShell();
    expect(container.querySelectorAll('.glass-backdrop')).toHaveLength(0);
    const bar = container.querySelector('.appbar') as HTMLElement;
    expect(bar.querySelector('header .brand')).not.toBeNull();
    expect(bar.contains(screen.getByRole('complementary', { name: 'Bočni meni' }))).toBe(true);
    expect(screen.getByText('sadržaj stranice')).toBeInTheDocument();
  });

  it('ends every dashboard page with the copyright line and keeps no other signature', () => {
    renderShell();
    const footer = screen.getByRole('contentinfo');
    expect(footer.previousElementSibling).toHaveAttribute('id', 'main-content');
    expect(footer.textContent).toBe('Copyright © 2026 Centralni Admin. Webmaster: Ald1n');
    expect(screen.getByRole('link', { name: 'Ald1n' })).toHaveAttribute('href', 'https://ald1n.com/');
    expect(screen.queryByText(/Autor/)).not.toBeInTheDocument();
  });

  it('opens the drawer from the menu button and reports it to assistive technology', async () => {
    const { container } = renderShell();
    const menu = screen.getByRole('button', { name: 'Meni' });
    expect(menu).toHaveAttribute('aria-expanded', 'false');
    expect(shell(container)).not.toHaveClass('nav-open');
    await userEvent.click(menu);
    expect(menu).toHaveAttribute('aria-expanded', 'true');
    expect(shell(container)).toHaveClass('nav-open');
  });

  it('closes the drawer on Escape', async () => {
    const { container } = renderShell();
    await userEvent.click(screen.getByRole('button', { name: 'Meni' }));
    await userEvent.keyboard('{Escape}');
    expect(shell(container)).not.toHaveClass('nav-open');
  });

  it('closes the drawer when the scrim (anywhere outside it) is clicked', async () => {
    const { container } = renderShell();
    await userEvent.click(screen.getByRole('button', { name: 'Meni' }));
    await userEvent.click(container.querySelector('.shell-scrim') as HTMLElement);
    expect(shell(container)).not.toHaveClass('nav-open');
  });

  it('closes the drawer after following a link in it', async () => {
    const { container, rerender } = renderShell();
    await userEvent.click(screen.getByRole('button', { name: 'Meni' }));
    pathname = '/clients';
    rerender(
      <QueryClientProvider client={new QueryClient()}>
          <AppShell>
            <p>sadržaj stranice</p>
          </AppShell>
      </QueryClientProvider>
    );
    expect(shell(container)).not.toHaveClass('nav-open');
  });

  it('titles the top bar after the current section, as plain text so the page keeps the only h1', () => {
    pathname = '/clients/abc';
    renderShell();
    expect(screen.getByTestId('topbar-title')).toHaveTextContent('Klijenti');
    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
  });

  it('moves focus to the first drawer link on open and back to the menu button on Escape', async () => {
    renderShell();
    const menu = screen.getByRole('button', { name: 'Meni' });
    await userEvent.click(menu);
    expect(screen.getByRole('link', { name: 'Kontrolna tabla' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(menu).toHaveFocus();
  });

  it('returns focus to the menu button when the scrim closes the drawer', async () => {
    const { container } = renderShell();
    const menu = screen.getByRole('button', { name: 'Meni' });
    await userEvent.click(menu);
    await userEvent.click(container.querySelector('.shell-scrim') as HTMLElement);
    expect(menu).toHaveFocus();
  });
});

describe('AppShell drawer isolation (phone width)', () => {
  function phone(matches: boolean) {
    window.matchMedia = ((q: string) => ({
      matches: q.includes('max-width: 900px') ? matches : false,
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  }
  const main = (c: HTMLElement) => c.querySelector('.shell-main') as HTMLElement;

  it('makes the page behind the open drawer inert, so Tab and a screen reader stay in the drawer', async () => {
    phone(true);
    const { container } = renderShell();
    expect(main(container)).not.toHaveAttribute('inert');
    await userEvent.click(screen.getByRole('button', { name: 'Meni' }));
    expect(main(container)).toHaveAttribute('inert');
    await userEvent.keyboard('{Escape}');
    expect(main(container)).not.toHaveAttribute('inert');
  });

  it('still hands focus back to the menu button, which sits inside the part that was inert', async () => {
    phone(true);
    renderShell();
    const menu = screen.getByRole('button', { name: 'Meni' });
    await userEvent.click(menu);
    await userEvent.keyboard('{Escape}');
    expect(menu).toHaveFocus();
  });

  it('does not make anything inert at desktop width, where the sidebar is not a drawer', async () => {
    phone(false);
    const { container } = renderShell();
    await userEvent.click(screen.getByRole('button', { name: 'Meni' }));
    expect(main(container)).not.toHaveAttribute('inert');
  });
});

describe('AppShell drawer isolation: the quick-action dock', () => {
  function phone() {
    window.matchMedia = ((q: string) => ({
      matches: q.includes('max-width: 900px'),
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  }

  it('is inert too while the phone drawer is open, so Tab cannot reach it behind the scrim', async () => {
    phone();
    renderShell();
    const dock = await screen.findByRole('navigation', { name: 'Brze akcije' });
    expect(dock).not.toHaveAttribute('inert');
    await userEvent.click(screen.getByRole('button', { name: 'Meni' }));
    expect(dock).toHaveAttribute('inert');
    await userEvent.keyboard('{Escape}');
    expect(dock).not.toHaveAttribute('inert');
  });
});

describe('AppShell back to top', () => {
  it('renders exactly one Back to top button once scrolled, and it is inert while the phone drawer is open', async () => {
    window.matchMedia = ((q: string) => ({
      matches: q.includes('max-width: 900px'),
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
    Object.defineProperty(window, 'scrollY', { value: 2000, configurable: true });
    const { container } = renderShell();
    await screen.findByRole('navigation', { name: 'Brze akcije' });
    const buttons = container.ownerDocument.querySelectorAll('.back-to-top');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).not.toHaveAttribute('inert');
    await userEvent.click(screen.getByRole('button', { name: 'Meni' }));
    expect(buttons[0]).toHaveAttribute('inert');
    Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
  });
});
