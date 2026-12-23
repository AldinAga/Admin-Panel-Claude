import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

// The page keeps its filters in the URL; this fake router writes replace() calls back into the params it serves.
let params = new URLSearchParams();
const replace = vi.fn((url: string) => {
  params = new URLSearchParams(url.split('?')[1] ?? '');
});
vi.mock('next/navigation', () => ({
  useSearchParams: () => params,
  useRouter: () => ({ replace }),
  usePathname: () => '/audit',
}));

import AuditPage from '@/app/(dashboard)/audit/page';

const event = (id: number) => ({
  id,
  createdAt: '2026-10-01T10:00:00.000Z',
  actorType: 'operator',
  actorId: 'op-1',
  action: `client.update.${id}`,
  entityType: 'client',
  entityId: `c-${id}`,
  before: null,
  after: { name: 'x' },
  ip: '10.0.0.1',
});

let fetchMock: ReturnType<typeof vi.fn>;
const auditCalls = () =>
  fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/api/admin/audit'));

beforeEach(() => {
  params = new URLSearchParams();
  replace.mockClear();
  fetchMock = vi.fn().mockImplementation(async (url: string) => {
    const q = new URL(url, 'http://x').searchParams;
    if (q.get('cursor') === 'cur-2') {
      return new Response(JSON.stringify({ items: [event(3)], nextCursor: null }), { status: 200 });
    }
    return new Response(JSON.stringify({ items: [event(2), event(1)], nextCursor: 'cur-2' }), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return render(<AuditPage />, { wrapper });
}

describe('AuditPage', () => {
  it('lists events with their fields', async () => {
    renderPage();
    expect(await screen.findByText('client.update.2')).toBeTruthy();
    expect(screen.getByText('client.update.1')).toBeTruthy();
    expect(screen.getAllByText('10.0.0.1').length).toBe(2);
    expect(screen.getByText('c-2')).toBeTruthy();
  });

  it('shows the reason of a status change as text next to the event', async () => {
    fetchMock.mockImplementation(async () =>
      new Response(
        JSON.stringify({ items: [{ ...event(5), action: 'subscription.cancel', after: { status: 'cancelled', reason: 'Klijent zatvorio firmu' } }], nextCursor: null }),
        { status: 200 },
      ),
    );
    renderPage();
    expect(await screen.findByText('Razlog: Klijent zatvorio firmu')).toBeTruthy();
  });

  it('sends the cursor it received as nextCursor, and can go back', async () => {
    renderPage();
    await screen.findByText('client.update.2');
    fireEvent.click(screen.getByRole('button', { name: 'Sledeća' }));
    expect(await screen.findByText('client.update.3')).toBeTruthy();
    expect(auditCalls().some((u) => u.includes('cursor=cur-2'))).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Prethodna' }));
    expect(await screen.findByText('client.update.2')).toBeTruthy();
  });

  it('reads filters from the URL and sends them', async () => {
    params = new URLSearchParams('entityType=client&entityId=c-9');
    renderPage();
    await screen.findByText('client.update.2');
    const url = auditCalls()[0];
    expect(url).toContain('entityType=client');
    expect(url).toContain('entityId=c-9');
    expect((screen.getByLabelText('Tip entiteta') as HTMLInputElement).value).toBe('client');
    expect((screen.getByLabelText('ID entiteta') as HTMLInputElement).value).toBe('c-9');
  });

  it('never sends entityId without entityType', async () => {
    params = new URLSearchParams('entityId=c-9');
    renderPage();
    await screen.findByText('client.update.2');
    expect(auditCalls()[0]).not.toContain('entityId');
  });

  it('writes applied filters to the URL', async () => {
    renderPage();
    await screen.findByText('client.update.2');
    fireEvent.change(screen.getByLabelText('Tip entiteta'), { target: { value: 'client' } });
    fireEvent.change(screen.getByLabelText('ID entiteta'), { target: { value: 'c-5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Primeni filter' }));
    expect(replace).toHaveBeenCalledWith('/audit?entityType=client&entityId=c-5');
  });

  it('resets the cursor history when a filter changes', async () => {
    const view = renderPage();
    await screen.findByText('client.update.2');
    fireEvent.click(screen.getByRole('button', { name: 'Sledeća' }));
    await screen.findByText('client.update.3');
    params = new URLSearchParams('entityType=client');
    view.rerender(<AuditPage />);
    await waitFor(() =>
      expect(auditCalls().some((u) => u.includes('entityType=client') && !u.includes('cursor'))).toBe(true)
    );
    await screen.findByText('client.update.2');
    expect((screen.getByRole('button', { name: 'Prethodna' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows the API error message as received', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ code: 'validation_error', message: 'Neispravan kursor.' }), { status: 400 })
      )
    );
    renderPage();
    expect(await screen.findByText('Neispravan kursor.')).toBeTruthy();
  });

  it('renders its filter form and list without React key warnings, also across a filter change', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    params = new URLSearchParams('entityType=client');
    const view = renderPage();
    await screen.findByText('client.update.2');
    params = new URLSearchParams('entityType=client&entityId=c-1');
    view.rerender(<AuditPage />);
    await screen.findByText('client.update.2');
    const keyWarnings = errors.mock.calls.filter((c) => String(c[0]).includes('same key'));
    errors.mockRestore();
    expect(keyWarnings).toEqual([]);
  });
});
