import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BankLinePostDialog } from '@/components/BankLinePostDialog';
import type { BankLine } from '@/lib/schemas';

const client = { id: 'c-1', createdAt: '2026-10-01T10:00:00.000Z', name: 'Kafe Dunav', legalName: null, pib: null, registrationNumber: null, address: null, contactEmail: null, sefId: null, status: 'active', notes: null };
const invoice = {
  id: 'inv-1', number: '2026-00001', reference: '97123456789', clientId: 'c-1', clientName: 'Kafe Dunav', subscriptionId: 's-1', productKey: 'pos',
  periodStart: '2026-11-01', periodEnd: '2026-12-01', issueDate: '2026-10-20', dueDate: '2026-11-01', currency: 'RSD', netMinor: 100000, vatMinor: 20000,
  totalMinor: 120000, paidMinor: 0, status: 'issued', overdue: false, sefStatus: 'failed', sefError: null, pdfStatus: 'failed', emailStatus: 'not_applicable', createdAt: '2026-10-20T10:00:00.000Z',
};
const line: BankLine = {
  id: 'l-1', lineNo: 2, bookedOn: '2026-12-01', amountMinor: 120000, currency: 'RSD', payerName: '<b>Kafe</b>', payerAccount: '160-1', reference: '97123456789',
  purpose: 'Naknada', bankTxId: null, status: 'suggested', matchExact: true, paymentId: null,
  suggestedInvoice: { id: 'inv-1', number: '2026-00001', clientId: 'c-1', clientName: 'Kafe Dunav', openMinor: 120000 },
};
const payment = {
  id: 'p-1', clientId: 'c-1', clientName: 'Kafe Dunav', amountMinor: 120000, allocatedMinor: 120000, currency: 'RSD', receivedOn: '2026-12-01', source: 'bank_import', bankLineId: 'l-1',
  reference: '', note: '', status: 'posted', reversedAt: null, reverseReason: null, allocations: [], createdAt: '2026-12-01T10:00:00.000Z',
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let fetchMock: ReturnType<typeof vi.fn>;
let respond: () => Response;
const posts = () => fetchMock.mock.calls.filter(([u, init]) => String(u).includes('/lines/') && init?.method === 'POST');

beforeEach(() => {
  respond = () => json(payment, 201);
  fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const u = new URL(url, 'http://x');
    if (u.pathname === '/api/admin/clients') return json({ items: [client], nextCursor: null });
    if (u.pathname === '/api/admin/clients/c-1') return json(client);
    if (u.pathname === '/api/admin/invoices') return json({ items: [invoice], nextCursor: null });
    if (init?.method === 'POST') return respond();
    return json({ code: 'not_found', message: 'nema' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function setup(over: Partial<BankLine> = {}, onPosted = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={qc}>
      <BankLinePostDialog importId="imp-1" line={{ ...line, ...over }} onClose={vi.fn()} onPosted={onPosted} />
    </QueryClientProvider>
  );
  return { onPosted, container, qc };
}

describe('BankLinePostDialog', () => {
  it('prefills the client and allocation from the suggestion and posts the exact body', async () => {
    const { onPosted } = setup();
    await waitFor(() => expect((screen.getByLabelText('Raspoređeno na fakturu 2026-00001') as HTMLInputElement).value).toBe('1.200,00'));
    expect((screen.getByLabelText('Klijent') as HTMLSelectElement).value).toBe('c-1');
    fireEvent.click(screen.getByRole('button', { name: 'Proknjiži' }));
    await waitFor(() => expect(posts().length).toBe(1));
    expect(posts()[0][0]).toBe('/api/admin/bank-imports/imp-1/lines/l-1/post');
    expect(JSON.parse(String(posts()[0][1].body))).toEqual({ clientId: 'c-1', allocations: [{ invoiceId: 'inv-1', amountMinor: 120000 }] });
    await waitFor(() => expect(onPosted).toHaveBeenCalledTimes(1));
  });

  it('fixes the amount to the line: it cannot be edited and a larger split blocks submit', async () => {
    setup();
    const alloc = await screen.findByLabelText('Raspoređeno na fakturu 2026-00001');
    expect(screen.queryByLabelText('Iznos')).toBeNull();
    expect(screen.getByText('Iznos stavke: 1.200,00 RSD')).toBeTruthy();
    fireEvent.change(alloc, { target: { value: '1.300,00' } });
    expect((screen.getByRole('button', { name: 'Proknjiži' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('sends one request on a double click', async () => {
    setup();
    await waitFor(() => expect((screen.getByLabelText('Raspoređeno na fakturu 2026-00001') as HTMLInputElement).value).toBe('1.200,00'));
    const submit = screen.getByRole('button', { name: 'Proknjiži' });
    act(() => {
      fireEvent.click(submit);
      fireEvent.click(submit);
    });
    await waitFor(() => expect(posts().length).toBe(1));
    expect(posts().length).toBe(1);
  });

  it('shows line_not_open inline and stays open', async () => {
    respond = () => json({ code: 'line_not_open', message: 'Stavka više nije otvorena.' }, 409);
    const { onPosted } = setup();
    await waitFor(() => expect((screen.getByLabelText('Raspoređeno na fakturu 2026-00001') as HTMLInputElement).value).toBe('1.200,00'));
    fireEvent.click(screen.getByRole('button', { name: 'Proknjiži' }));
    expect(await screen.findByText('Stavka više nije otvorena.')).toBeTruthy();
    expect(onPosted).not.toHaveBeenCalled();
  });

  it('refreshes the bank lines when the server says the line is no longer open', async () => {
    respond = () => json({ code: 'line_not_open', message: 'Stavka više nije otvorena.' }, 409);
    const { qc } = setup();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    await waitFor(() => expect((screen.getByLabelText('Raspoređeno na fakturu 2026-00001') as HTMLInputElement).value).toBe('1.200,00'));
    fireEvent.click(screen.getByRole('button', { name: 'Proknjiži' }));
    await screen.findByText('Stavka više nije otvorena.');
    expect(spy.mock.calls.some(([f]) => JSON.stringify((f as { queryKey: unknown }).queryKey) === JSON.stringify(['bank-lines']))).toBe(true);
  });

  it('renders payer name and purpose as text, not markup', async () => {
    const { container } = setup({ payerName: '<img src=x onerror=alert(1)>', purpose: '<b>x</b>' });
    await screen.findByText('<img src=x onerror=alert(1)>');
    expect(container.ownerDocument.querySelector('img')).toBeNull();
    expect(container.ownerDocument.querySelector('[role=dialog] b')).toBeNull();
  });
});
