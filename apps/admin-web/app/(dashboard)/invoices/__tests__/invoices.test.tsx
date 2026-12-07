import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

let params = new URLSearchParams();
const replace = vi.fn((url: string) => {
  params = new URLSearchParams(url.split('?')[1] ?? '');
});
vi.mock('next/navigation', () => ({
  useSearchParams: () => params,
  useRouter: () => ({ replace, push: vi.fn() }),
  usePathname: () => '/invoices',
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import InvoicesPage from '@/app/(dashboard)/invoices/page';

export const invoice = (n: number, over: Record<string, unknown> = {}) => ({
  id: `inv-${n}`,
  number: `2026-0000${n}`,
  reference: `97202600${n}00`.slice(0, 11),
  clientId: 'c-1',
  clientName: `Klijent ${n}`,
  subscriptionId: 's-1',
  productKey: 'pos',
  periodStart: '2026-12-01T00:00:00.000Z',
  periodEnd: '2027-01-01T00:00:00.000Z',
  issueDate: '2026-11-20',
  dueDate: '2026-12-01',
  currency: 'RSD',
  netMinor: 100000,
  vatMinor: 20000,
  totalMinor: 120000,
  paidMinor: 20000,
  status: 'issued',
  overdue: false,
  sefStatus: 'not_applicable',
  sefError: null,
  pdfStatus: 'pending',
  emailStatus: 'not_applicable',
  createdAt: '2026-11-20T10:00:00.000Z',
  ...over,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let fetchMock: ReturnType<typeof vi.fn>;
let listResponse: () => Response;
let permissions: string[];
const calls = (method: string, prefix: string) =>
  fetchMock.mock.calls.filter(([u, init]) => String(u).startsWith(prefix) && (init?.method ?? 'GET') === method);

beforeEach(() => {
  params = new URLSearchParams();
  replace.mockClear();
  permissions = ['client.read'];
  listResponse = () => json({ items: [invoice(2), invoice(1, { overdue: true, sefStatus: 'failed', sefError: 'sef_not_configured' })], nextCursor: 'cur-2' });
  fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const u = new URL(url, 'http://x');
    if (u.pathname === '/api/admin/invoices' && (init?.method ?? 'GET') === 'GET') {
      if (u.searchParams.get('cursor') === 'cur-2') return json({ items: [invoice(3)], nextCursor: null });
      return listResponse();
    }
    if (u.pathname === '/api/auth/me') {
      return json({ id: 'o', email: 'o@x', name: 'O', roles: [], permissions, expiresAt: '2099-01-01T00:00:00.000Z' });
    }
    return json({ code: 'not_found', message: 'nema' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <InvoicesPage />
    </QueryClientProvider>
  );
}

describe('InvoicesPage', () => {
  it('lists invoices with number link, formatted amounts, overdue flag and the SEF error', async () => {
    renderPage();
    const link = await screen.findByRole('link', { name: '2026-00002' });
    expect(link.getAttribute('href')).toBe('/invoices/inv-2');
    const table = screen.getByRole('table', { name: 'Fakture' });
    const rows = within(table).getAllByRole('row');
    expect(rows.length).toBe(3); // header + 2
    expect(within(rows[1]).getByText('1.200,00 RSD')).toBeTruthy();
    expect(within(rows[1]).getByText('200,00 RSD')).toBeTruthy();
    // Second row is overdue and has a failed SEF delivery: both are visible as text, the error also in a title.
    expect(within(rows[2]).getByText('Dospela')).toBeTruthy();
    const err = within(rows[2]).getByText('SEF nije konfigurisan');
    expect(err.closest('[title]')?.getAttribute('title')).toBe('SEF nije konfigurisan');
  });

  it('pages with the cursor it was given', async () => {
    renderPage();
    await screen.findByText('2026-00002');
    fireEvent.click(screen.getByRole('button', { name: 'Sledeća' }));
    expect(await screen.findByText('2026-00003')).toBeTruthy();
    expect(calls('GET', '/api/admin/invoices').some(([u]) => String(u).includes('cursor=cur-2'))).toBe(true);
  });

  it('keeps filters in the URL and sends them to the API', async () => {
    params = new URLSearchParams('status=issued&overdue=true&sef=failed&clientId=c-9');
    renderPage();
    await screen.findByText('2026-00002');
    const url = String(calls('GET', '/api/admin/invoices')[0][0]);
    expect(url).toContain('status=issued');
    expect(url).toContain('overdue=true');
    expect(url).toContain('sef=failed');
    expect(url).toContain('clientId=c-9');
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'paid' } });
    expect(replace).toHaveBeenCalledTimes(1);
    const next = new URLSearchParams(String(replace.mock.calls[0][0]).split('?')[1]);
    expect(next.get('status')).toBe('paid');
    // The other filters survive a change of one.
    expect(next.get('overdue')).toBe('true');
    expect(next.get('clientId')).toBe('c-9');
  });

  it('shows the empty text', async () => {
    listResponse = () => json({ items: [], nextCursor: null });
    renderPage();
    expect(await screen.findByText('Nema faktura za izabrane filtere.')).toBeTruthy();
  });

  it('shows "Nemate dozvolu" on 403', async () => {
    listResponse = () => json({ code: 'forbidden', message: 'zabranjeno' }, 403);
    renderPage();
    expect(await screen.findByText('Nemate dozvolu')).toBeTruthy();
  });

  it('shows the error with a retry that refetches', async () => {
    listResponse = () => json({ code: 'boom', message: 'Server je pao.' }, 500);
    renderPage();
    expect(await screen.findByText('Server je pao.')).toBeTruthy();
    listResponse = () => json({ items: [invoice(2)], nextCursor: null });
    fireEvent.click(screen.getByRole('button', { name: 'Pokušaj ponovo' }));
    expect(await screen.findByText('2026-00002')).toBeTruthy();
  });

  it('renders API text as text, never as markup', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    listResponse = () => json({ items: [invoice(1, { clientName: evil, sefStatus: 'failed', sefError: evil })], nextCursor: null });
    renderPage();
    expect(await screen.findByText(evil, { selector: 'td' })).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
  });
});
