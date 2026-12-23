import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi } from 'vitest';

const push = vi.fn();
const nav = vi.hoisted(() => ({ path: '/dashboard' }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }), usePathname: () => nav.path }));
vi.mock('@/hooks/useMe', () => ({
  useMe: () => ({
    data: {
      id: '1',
      email: 'a@b.rs',
      name: 'Marko Marković',
      roles: ['owner', 'auditor'],
      permissions: [],
      expiresAt: 'x',
    },
  }),
}));

import DashboardHeader from '@/components/DashboardHeader';
import { ThemeProvider } from '@/components/ThemeProvider';

function setup() {
  const client = new QueryClient();
  client.setQueryData(['me'], { name: 'cached' });
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <DashboardHeader />
      </ThemeProvider>
    </QueryClientProvider>
  );
  return client;
}

describe('DashboardHeader operator area', () => {
  beforeEach(() => {
    push.mockReset();
    nav.path = '/dashboard';
    vi.restoreAllMocks();
    window.matchMedia = ((q: string) => ({
      matches: false,
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  });

  it('shows the name and the role labels, unknown roles raw', () => {
    setup();
    expect(screen.getByText('Marko Marković')).toBeInTheDocument();
    expect(screen.getByText('Vlasnik, auditor')).toBeInTheDocument();
  });

  it.each([
    ['/fleet', 'Flota'],
    ['/fleet/abc', 'Flota'],
    ['/installations', 'Instalacije'],
    ['/installations/abc', 'Instalacija'],
    ['/releases', 'Izdanja'],
    ['/crash-reports', 'Prijave rušenja'],
    ['/crash-reports/abc', 'Prijave rušenja'],
  ])('the phase 3 page %s has its own title, not the fallback', (path, title) => {
    nav.path = path;
    setup();
    expect(screen.getByTestId('topbar-title')).toHaveTextContent(title);
  });

  it('logs out, clears the query cache, then goes to /login', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    const client = setup();
    await userEvent.click(screen.getByRole('button', { name: 'Odjavi se' }));

    await waitFor(() => expect(push).toHaveBeenCalledWith('/login'));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/auth/logout');
    expect((init as RequestInit).method).toBe('POST');
    expect(client.getQueryData(['me'])).toBeUndefined();
  });

  it('stays put and says so when logout fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network'));
    setup();
    await userEvent.click(screen.getByRole('button', { name: 'Odjavi se' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Odjava nije uspela');
    expect(push).not.toHaveBeenCalled();
  });
});
