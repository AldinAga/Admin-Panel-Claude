import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => '/x/1',
  useParams: () => ({ id: 'x-1' }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import ClientDetailPage from '@/app/(dashboard)/clients/[id]/page';
import SubscriptionPage from '@/app/(dashboard)/subscriptions/[id]/page';
import InstallationPage from '@/app/(dashboard)/installations/[id]/page';
import ProductDetailPage from '@/app/(dashboard)/products/[id]/page';

/**
 * A detail page's real h1 is the record's name, which only exists once the record has loaded. While it loads, and
 * when it fails, the page used to have no h1 at all (the top bar title is a paragraph). Each page therefore renders
 * a visually hidden fallback h1 until the record is there.
 */
const PAGES: [string, () => ReactNode, string][] = [
  ['client', () => <ClientDetailPage />, 'Klijent'],
  ['subscription', () => <SubscriptionPage />, 'Pretplata'],
  ['installation', () => <InstallationPage />, 'Instalacija'],
  ['product', () => <ProductDetailPage />, 'Proizvod'],
];

function renderWith(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each(PAGES)('%s detail page', (_name, page, title) => {
  it('has one visually hidden h1 while the record loads', () => {
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})));
    renderWith(page());
    const h1 = screen.getAllByRole('heading', { level: 1 });
    expect(h1).toHaveLength(1);
    expect(h1[0]).toHaveClass('page-title-sr');
    expect(h1[0]).toHaveTextContent(title);
  });

  it('keeps that h1 when loading fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => new Response(JSON.stringify({ code: 'boom', message: 'Greška.' }), { status: 500 }))
    );
    renderWith(page());
    await waitFor(() => expect(screen.queryByText(/Učitavanje/i)).toBeNull());
    const h1 = screen.getAllByRole('heading', { level: 1 });
    expect(h1).toHaveLength(1);
    expect(h1[0]).toHaveClass('page-title-sr');
  });
});
