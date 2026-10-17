import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'x-1' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import AuditPage from '@/app/(dashboard)/audit/page';
import ClientsPage from '@/app/(dashboard)/clients/page';
import KeysPage from '@/app/(dashboard)/keys/page';
import OperatorsPage from '@/app/(dashboard)/operators/page';
import OutboxPage from '@/app/(dashboard)/outbox/page';
import ProductsPage from '@/app/(dashboard)/products/page';

/**
 * Review Focus 3 (many rows on a phone): every list page puts its table in a glass card whose OWN box scrolls
 * sideways, so a wide table never widens the page. jsdom has no layout, so this pins the structure; the CSS that makes
 * the structure scroll is pinned in components/__tests__/page-layout.test.ts, and the screenshots at 375 px show it.
 */
const me = {
  id: 'o',
  email: 'o@x',
  name: 'Ana',
  roles: ['owner'],
  permissions: ['client.write', 'product.write', 'key.rotate', 'operator.manage', 'outbox.manage'],
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
};
const at = '2026-10-01T10:00:00.000Z';
const BODIES: Record<string, unknown> = {
  '/api/auth/me': me,
  '/api/admin/clients': {
    items: [
      {
        id: 'c-1',
        createdAt: at,
        name: 'Klijent 1',
        legalName: null,
        pib: null,
        registrationNumber: null,
        address: null,
        contactEmail: null,
        sefId: null,
        status: 'active',
        notes: null,
      },
    ],
    nextCursor: null,
  },
  '/api/admin/products': {
    items: [
      {
        id: 'p-1',
        createdAt: at,
        name: 'POS',
        key: 'pos',
        deliveryKinds: ['hosted'],
        status: 'active',
        defaultExpiryMode: 'hard_lock',
        leaseDays: 30,
        graceDays: 7,
      },
    ],
    nextCursor: null,
  },
  '/api/admin/keys': {
    keys: [{ keyId: 'k-1', status: 'active', activeFrom: at, activeUntil: null, retireAfter: null, publicKey: 'P' }],
    latestKeySetIssuedAt: at,
  },
  '/api/admin/operators': {
    items: [{ id: 'op-1', email: 'a@b.rs', displayName: 'Ana', status: 'active', roles: ['support'], createdAt: at, lastLoginAt: at }],
    nextCursor: null,
  },
  '/api/admin/outbox': {
    items: [{ seq: 1, kind: 'subscription.changed', payload: {}, attempts: 3, lastError: 'x', lastAttemptAt: at, createdAt: at }],
    nextCursor: null,
  },
  '/api/admin/audit': {
    items: [
      {
        id: 1,
        createdAt: at,
        actorType: 'operator',
        actorId: 'op-1',
        action: 'client.update',
        entityType: 'client',
        entityId: 'c-1',
        before: null,
        after: null,
        ip: null,
      },
    ],
    nextCursor: null,
  },
};

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (url: string) => {
      const path = String(url).split('?')[0];
      return new Response(JSON.stringify(BODIES[path] ?? { items: [], nextCursor: null }), { status: 200 });
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderPage(page: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{page}</QueryClientProvider>);
}

const PAGES: [string, ReactNode][] = [
  ['clients', <ClientsPage key="a" />],
  ['products', <ProductsPage key="b" />],
  ['keys', <KeysPage key="c" />],
  ['operators', <OperatorsPage key="d" />],
  ['outbox', <OutboxPage key="e" />],
  ['audit', <AuditPage key="f" />],
];

describe.each(PAGES)('%s page in glass', (_name, page) => {
  it('puts the table in a scroller that sits inside a glass card', async () => {
    const { container } = renderPage(page);
    const table = await screen.findByRole('table');
    const scroller = table.closest('.data-scroll');
    expect(scroller, 'the table is wrapped in .data-scroll').not.toBeNull();
    expect(scroller!.closest('.glass'), 'the scroller is inside a .glass card').not.toBeNull();
    expect(table).toHaveClass('data-table');
    // The pre-redesign flat white card must be gone.
    expect(container.querySelector('.bg-white')).toBeNull();
  });

  it('draws the pager buttons as glass buttons', async () => {
    renderPage(page);
    await screen.findByRole('table');
    // The keys list is one page by design and has no pager; every other list does.
    const pager = screen.queryByRole('navigation', { name: /Straničenje/ });
    if (_name === 'keys') return expect(pager).toBeNull();
    expect(pager).not.toBeNull();
    for (const b of pager!.querySelectorAll('button')) expect(b).toHaveClass('btn-glass');
  });
});

describe('empty and failed states', () => {
  it('an empty list says so inside the card', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 })));
    renderPage(<ClientsPage />);
    const empty = await screen.findByText('Nema klijenata za izabrani filter.');
    expect(empty).toHaveClass('empty-state');
    expect(empty.closest('.glass')).not.toBeNull();
  });

  it('a failed list is an alert drawn as a notice, not a flat red box', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => new Response(JSON.stringify({ message: 'Servis nije dostupan' }), { status: 500 })),
    );
    const { container } = renderPage(<ClientsPage />);
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(alert).toHaveClass('notice'));
    expect(container.querySelector('.bg-red-50')).toBeNull();
  });
});
