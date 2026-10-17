import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import AppShell from '@/components/AppShell';
import { ThemeProvider } from '@/components/ThemeProvider';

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
      <ThemeProvider>
        <AppShell>
          <p>sadržaj stranice</p>
        </AppShell>
      </ThemeProvider>
    </QueryClientProvider>
  );
}
const shell = (c: HTMLElement) => c.querySelector('.shell') as HTMLElement;

describe('AppShell', () => {
  it('mounts the glass backdrop once, beside the sidebar, top bar and page content', () => {
    const { container } = renderShell();
    expect(container.querySelectorAll('.glass-backdrop')).toHaveLength(1);
    expect(screen.getByRole('complementary', { name: 'Bočni meni' })).toHaveClass('glass');
    expect(screen.getByText('sadržaj stranice')).toBeInTheDocument();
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
        <ThemeProvider>
          <AppShell>
            <p>sadržaj stranice</p>
          </AppShell>
        </ThemeProvider>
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

  it('has a search pill that advertises Ctrl K and is a harmless button until the palette is wired', async () => {
    renderShell();
    const search = screen.getByRole('button', { name: /pretraga/i });
    expect(search).toHaveTextContent('Ctrl K');
    // Not a live control yet: it must not announce a function it lacks.
    expect(search).toHaveAttribute('aria-disabled', 'true');
    expect(search).toHaveAttribute('title', 'Uskoro');
    await userEvent.click(search);
    expect(screen.getByText('sadržaj stranice')).toBeInTheDocument();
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
