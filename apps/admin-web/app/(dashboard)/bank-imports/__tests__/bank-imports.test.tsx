import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

let params = new URLSearchParams();
const replace = vi.fn((url: string) => {
  params = new URLSearchParams(url.split('?')[1] ?? '');
});
vi.mock('next/navigation', () => ({
  useSearchParams: () => params,
  useRouter: () => ({ replace, push: vi.fn() }),
  usePathname: () => '/bank-imports/imp-1',
  useParams: () => ({ id: 'imp-1' }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import BankImportsPage from '@/app/(dashboard)/bank-imports/page';
import BankImportDetailPage from '@/app/(dashboard)/bank-imports/[id]/page';

const imp = (n: number) => ({ id: `imp-${n}`, filename: `izvod-${n}.csv`, createdAt: '2026-12-01T10:00:00.000Z', lineCount: 10, creditCount: 8, skippedDebits: 2, duplicates: 1, posted: 3, suggested: 2, unmatched: 1, ignored: 1 });
const line = (n: number, over: Record<string, unknown> = {}) => ({
  id: `l-${n}`, lineNo: n, bookedOn: '2026-12-01', amountMinor: 120000, currency: 'RSD', payerName: `Uplatilac ${n}`, payerAccount: '160-1', reference: '97123456789',
  purpose: `Svrha ${n}`, bankTxId: null, status: 'unmatched', suggestedInvoice: null, matchExact: false, paymentId: null, ...over,
});
const suggestion = { id: 'inv-1', number: '2026-00001', clientId: 'c-1', clientName: 'Kafe Dunav', openMinor: 120000 };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let fetchMock: ReturnType<typeof vi.fn>;
let permissions: string[];
let listResponse: () => Response;
let linesResponse: () => Response;
let ignoreResponse: () => Response;
let suggestedPages: { items: unknown[]; nextCursor: string | null }[];
let postExactResult: { posted: number; failed: { lineId: string; code: string }[]; next?: number | null };
const posts = (suffix: string) => fetchMock.mock.calls.filter(([u, init]) => String(u).endsWith(suffix) && init?.method === 'POST');

beforeEach(() => {
  params = new URLSearchParams();
  replace.mockClear();
  permissions = ['client.read', 'invoice.write'];
  listResponse = () => json({ items: [imp(1), imp(2)], nextCursor: null });
  linesResponse = () =>
    json({
      items: [
        line(1, { status: 'suggested', suggestedInvoice: suggestion, matchExact: true }),
        line(2, { status: 'suggested', suggestedInvoice: { ...suggestion, id: 'inv-2', number: '2026-00002' }, matchExact: false }),
        line(3, { payerName: '<img src=x onerror=alert(1)>', purpose: '<b>zlo</b>' }),
        line(4, { status: 'posted', paymentId: 'p-9' }),
      ],
      nextCursor: null,
    });
  suggestedPages = [
    { items: [line(1, { status: 'suggested', suggestedInvoice: suggestion, matchExact: true }), line(3, { status: 'suggested', suggestedInvoice: suggestion, matchExact: true, amountMinor: 120000 })], nextCursor: null },
  ];
  postExactResult = { posted: 2, failed: [{ lineId: 'l-3', code: 'over_allocation' }] };
  ignoreResponse = () => json(line(3, { status: 'ignored' }));
  fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const u = new URL(url, 'http://x');
    const method = init?.method ?? 'GET';
    if (u.pathname === '/api/admin/bank-imports' && method === 'GET') return listResponse();
    if (u.pathname === '/api/admin/bank-imports/imp-1/lines' && method === 'GET' && u.searchParams.get('status') === 'suggested' && u.searchParams.get('limit')) {
      const at = u.searchParams.get('cursor') ? 1 : 0;
      return json(suggestedPages[at]);
    }
    if (u.pathname === '/api/admin/bank-imports/imp-1/lines' && method === 'GET') return linesResponse();
    if (u.pathname === '/api/admin/bank-imports/imp-1/post-exact') {
      return json(u.searchParams.get('after') ? { posted: 1, failed: [], next: null } : postExactResult);
    }
    if (u.pathname === '/api/admin/bank-imports/imp-1/lines/l-3/ignore') return ignoreResponse();
    if (u.pathname === '/api/auth/me') return json({ id: 'o', email: 'o@x', name: 'O', roles: [], permissions, expiresAt: '2099-01-01T00:00:00.000Z' });
    if (u.pathname === '/api/admin/clients') return json({ items: [], nextCursor: null });
    return json({ code: 'not_found', message: 'nema' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderWith(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe('BankImportsPage', () => {
  it('shows the upload, the expected columns and the imports with their counts', async () => {
    renderWith(<BankImportsPage />);
    const link = await screen.findByRole('link', { name: 'izvod-1.csv' });
    expect(link.getAttribute('href')).toBe('/bank-imports/imp-1');
    expect(screen.getAllByRole('row').length).toBe(3); // header + two imports
    expect(await screen.findByLabelText('CSV izvod')).toBeTruthy();
    expect(screen.getByText(/poziv_na_broj/)).toBeTruthy();
  });

  it('truncates a long filename with a title and keeps the date on one line', async () => {
    const long = `${'izvod-banka-'.repeat(8)}.csv`;
    listResponse = () => json({ items: [{ ...imp(1), filename: long }], nextCursor: null });
    renderWith(<BankImportsPage />);
    const link = await screen.findByRole('link', { name: long });
    expect(link.getAttribute('title')).toBe(long);
    expect(link.classList.contains('import-file')).toBe(true);
    const cells = link.closest('tr')!.querySelectorAll('td');
    expect(cells[1].classList.contains('import-date')).toBe(true);
    const css = readFileSync(resolve(__dirname, '../../../globals.css'), 'utf8');
    expect(css).toMatch(/\.import-file \{[^}]*text-overflow: ellipsis/);
    expect(css).toMatch(/\.import-file \{[^}]*max-width:/);
    expect(css).toMatch(/\.import-date \{[^}]*white-space: nowrap/);
  });

  it('hides the upload without invoice.write but still lists', async () => {
    permissions = ['client.read'];
    renderWith(<BankImportsPage />);
    await screen.findByRole('link', { name: 'izvod-1.csv' });
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByLabelText('CSV izvod')).toBeNull();
  });

  it('renders empty, forbidden and error states', async () => {
    listResponse = () => json({ items: [], nextCursor: null });
    const first = renderWith(<BankImportsPage />);
    expect(await screen.findByText('Još nema uvezenih izvoda.')).toBeTruthy();
    first.unmount();
    listResponse = () => json({ code: 'forbidden', message: 'x' }, 403);
    const second = renderWith(<BankImportsPage />);
    expect(await screen.findByText('Nemate dozvolu')).toBeTruthy();
    second.unmount();
    listResponse = () => json({ code: 'boom', message: 'Greška na serveru.' }, 500);
    renderWith(<BankImportsPage />);
    expect(await screen.findByText('Greška na serveru.')).toBeTruthy();
  });
});

describe('BankImportDetailPage', () => {
  it('shows the suggestion and the exact flag, and the posted line links its payment', async () => {
    renderWith(<BankImportDetailPage />);
    expect(await screen.findByText('2026-00001')).toBeTruthy();
    expect(screen.getAllByText('tačan iznos').length).toBe(1);
    expect(screen.getAllByText('Kafe Dunav').length).toBe(2);
    expect(screen.getAllByRole('row').length).toBe(5); // header + four lines
    expect(screen.getByRole('link', { name: 'Uplata' }).getAttribute('href')).toBe('/payments/p-9');
  });

  it('asks before posting all exact lines, counting every exact line of the import and totalling per currency', async () => {
    // Two pages of suggested lines: the count must cover both, not just the page on screen.
    linesResponse = () => json({ items: [line(1, { status: 'suggested', suggestedInvoice: suggestion, matchExact: true })], nextCursor: null });
    suggestedPages = [
      { items: [line(1, { status: 'suggested', suggestedInvoice: suggestion, matchExact: true }), line(2, { status: 'suggested', suggestedInvoice: suggestion, matchExact: false })], nextCursor: 'c2' },
      { items: [line(5, { status: 'suggested', suggestedInvoice: suggestion, matchExact: true, amountMinor: 50000, currency: 'EUR' }), line(6, { status: 'suggested', suggestedInvoice: suggestion, matchExact: true })], nextCursor: null },
    ];
    renderWith(<BankImportDetailPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Proknjiži sve tačne' }));
    const dialog = await screen.findByRole('dialog', { name: /Proknjiži sve tačne/ });
    expect(within(dialog).getByText(/3 stavke/)).toBeTruthy();
    expect(within(dialog).getByText(/2\.400,00 RSD/)).toBeTruthy();
    expect(within(dialog).getByText(/500,00 EUR/)).toBeTruthy();
    expect(posts('/post-exact').length).toBe(0); // nothing posted before the yes
    fireEvent.click(within(dialog).getByRole('button', { name: 'Proknjiži sve' }));
    expect(await screen.findByText('Proknjiženo: 2')).toBeTruthy();
    expect(posts('/post-exact').length).toBe(1);
  });

  it('501+ exact lines: says it posts in steps of 500 and keeps asking with `after` until the server is done', async () => {
    suggestedPages = [{ items: Array.from({ length: 501 }, (_, i) => line(i + 1, { id: `x-${i + 1}`, status: 'suggested', suggestedInvoice: suggestion, matchExact: true })), nextCursor: null }];
    postExactResult = { posted: 2, failed: [{ lineId: 'x-9', code: 'over_allocation' }], next: 500 };
    renderWith(<BankImportDetailPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Proknjiži sve tačne' }));
    const dialog = await screen.findByRole('dialog', { name: /Proknjiži sve tačne/ });
    expect(within(dialog).getByText(/u koracima po 500/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Proknjiži sve' }));
    expect(await screen.findByText('Proknjiženo: 3')).toBeTruthy(); // 2 + 1 from the second step
    expect(posts('/post-exact').length).toBe(1);
    expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/post-exact?after=500')).length).toBe(1);
    expect(screen.getByText(/Stavka 9: Raspodela je veća/)).toBeTruthy();
  });

  it('names the failed line by its row number even when it is not on the loaded page', async () => {
    suggestedPages = [{ items: [line(7, { id: 'l-7', status: 'suggested', suggestedInvoice: suggestion, matchExact: true })], nextCursor: null }];
    postExactResult = { posted: 0, failed: [{ lineId: 'l-7', code: 'invoice_not_open' }] };
    renderWith(<BankImportDetailPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Proknjiži sve tačne' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Proknjiži sve' }));
    expect(await screen.findByText(/Stavka 7: Faktura je stornirana/)).toBeTruthy();
  });

  it('posts nothing and says so when the import has no exact lines', async () => {
    suggestedPages = [{ items: [line(2, { status: 'suggested', suggestedInvoice: suggestion, matchExact: false })], nextCursor: null }];
    renderWith(<BankImportDetailPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Proknjiži sve tačne' }));
    expect(await screen.findByText('Ovaj izvod nema stavki sa tačnim iznosom.')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(posts('/post-exact').length).toBe(0);
  });

  it('does not post when the confirmation is cancelled', async () => {
    renderWith(<BankImportDetailPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Proknjiži sve tačne' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Otkaži' }));
    await new Promise((r) => setTimeout(r, 30));
    expect(posts('/post-exact').length).toBe(0);
  });

  it('ignores a line after confirmation', async () => {
    renderWith(<BankImportDetailPage />);
    await screen.findByText('Uplatilac 1');
    const buttons = await screen.findAllByRole('button', { name: 'Zanemari' });
    fireEvent.click(buttons[buttons.length - 1]); // line 3 is the only unmatched row
    expect(posts('/lines/l-3/ignore').length).toBe(0);
    fireEvent.click(await screen.findByRole('button', { name: 'Potvrdi' }));
    await waitFor(() => expect(posts('/lines/l-3/ignore').length).toBe(1));
  });

  it('reloads the lines after the server refuses an ignore because the line is no longer open', async () => {
    ignoreResponse = () => json({ code: 'line_not_open', message: 'Stavka više nije otvorena.' }, 409);
    renderWith(<BankImportDetailPage />);
    await screen.findByText('Uplatilac 1');
    const loads = () => fetchMock.mock.calls.filter(([u, init]) => String(u).includes('/bank-imports/imp-1/lines') && (init?.method ?? 'GET') === 'GET').length;
    const before = loads();
    const buttons = await screen.findAllByRole('button', { name: 'Zanemari' });
    fireEvent.click(buttons[buttons.length - 1]);
    fireEvent.click(await screen.findByRole('button', { name: 'Potvrdi' }));
    expect(await screen.findByText('Stavka više nije otvorena.')).toBeTruthy();
    await waitFor(() => expect(loads()).toBeGreaterThan(before));
  });

  it('opens the post dialog for a suggested line', async () => {
    renderWith(<BankImportDetailPage />);
    const buttons = await screen.findAllByRole('button', { name: 'Proknjiži' });
    fireEvent.click(buttons[0]);
    expect(await screen.findByRole('dialog', { name: 'Proknjiži stavku izvoda' })).toBeTruthy();
  });

  it('shows no action buttons without invoice.write', async () => {
    permissions = ['client.read'];
    renderWith(<BankImportDetailPage />);
    await screen.findByText('Uplatilac 1');
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole('button', { name: 'Proknjiži' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Zanemari' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Proknjiži sve tačne/ })).toBeNull();
  });

  it('renders payer name and purpose as text, never as markup', async () => {
    const { container } = renderWith(<BankImportDetailPage />);
    await screen.findByText('<img src=x onerror=alert(1)>');
    expect(screen.getByText('<b>zlo</b>')).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
  });

  it('keeps the status filter in the URL and sends it', async () => {
    params = new URLSearchParams('status=suggested');
    renderWith(<BankImportDetailPage />);
    await screen.findByText('Uplatilac 1');
    const url = String(fetchMock.mock.calls.find(([u]) => String(u).includes('/lines'))![0]);
    expect(url).toContain('status=suggested');
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'duplicate' } });
    expect(replace).toHaveBeenCalledWith('/bank-imports/imp-1?status=duplicate');
  });

  it('renders the empty state', async () => {
    linesResponse = () => json({ items: [], nextCursor: null });
    renderWith(<BankImportDetailPage />);
    expect(await screen.findByText('Nema stavki za izabrani filter.')).toBeTruthy();
  });
});
