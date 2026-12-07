import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, replace: vi.fn() }) }));

import { InvoiceCreateDialog } from '@/components/InvoiceCreateDialog';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let fetchMock: ReturnType<typeof vi.fn>;
let postResponse: () => Response;
const posts = () => fetchMock.mock.calls.filter(([u, init]) => String(u) === '/api/admin/invoices' && init?.method === 'POST');
const onClose = vi.fn();

beforeEach(() => {
  push.mockClear();
  onClose.mockClear();
  postResponse = () => json({ id: 'inv-9' }, 201);
  fetchMock = vi.fn().mockImplementation(async () => postResponse());
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderDialog() {
  const qc = new QueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <InvoiceCreateDialog subscriptionId="s-1" currentPeriodEnd="2027-01-01T00:00:00.000Z" onClose={onClose} />
    </QueryClientProvider>
  );
}

// A minimal invoice detail so the response passes the contract schema.
const created = {
  id: 'inv-9', number: '2026-00009', reference: '12202600009', clientId: 'c-1', clientName: 'K', subscriptionId: 's-1', productKey: 'pos',
  periodStart: '2027-01-01T00:00:00.000Z', periodEnd: '2027-02-01T00:00:00.000Z', issueDate: '2026-12-08', dueDate: '2027-01-01',
  currency: 'RSD', netMinor: 1, vatMinor: 0, totalMinor: 1, paidMinor: 0, status: 'issued', overdue: false, sefStatus: 'pending', sefError: null,
  pdfStatus: 'pending', emailStatus: 'not_applicable', createdAt: '2026-12-08T10:00:00.000Z', vatRateBp: 0, vatNote: 'n', buyer: {}, seller: {},
  sefId: null, pdfError: null, emailError: null, voidedAt: null, voidReason: null, paidAt: null, lines: [], allocations: [], notices: [],
};

describe('InvoiceCreateDialog', () => {
  it('explains both modes and shows where the next period starts', () => {
    renderDialog();
    expect(screen.getByRole('radio', { name: /Sledeći period/ })).toBeTruthy();
    expect(screen.getByRole('radio', { name: /Obnova/ })).toBeTruthy();
    expect(screen.getByText(/Period počinje 01\.01\.2027\./)).toBeTruthy();
  });

  it('posts the exact body and opens the new invoice; a double click sends one request', async () => {
    postResponse = () => json(created, 201);
    renderDialog();
    const submit = screen.getByRole('button', { name: 'Izdaj fakturu' });
    act(() => {
      fireEvent.click(submit);
      fireEvent.click(submit);
    });
    await waitFor(() => expect(push).toHaveBeenCalledWith('/invoices/inv-9'));
    expect(posts().length).toBe(1);
    expect(JSON.parse(String(posts()[0][1].body))).toEqual({ subscriptionId: 's-1', mode: 'next' });
  });

  it('sends mode renew when chosen', async () => {
    postResponse = () => json(created, 201);
    renderDialog();
    fireEvent.click(screen.getByRole('radio', { name: /Obnova/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Izdaj fakturu' }));
    await waitFor(() => expect(posts().length).toBe(1));
    expect(JSON.parse(String(posts()[0][1].body))).toEqual({ subscriptionId: 's-1', mode: 'renew' });
  });

  it('on 409 unpaid_invoice_exists asks for confirmation and resends with force only after it', async () => {
    postResponse = () => json({ code: 'unpaid_invoice_exists', message: 'x' }, 409);
    renderDialog();
    fireEvent.click(screen.getByRole('radio', { name: /Obnova/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Izdaj fakturu' }));
    expect(await screen.findByText(/već postoji neplaćena faktura/)).toBeTruthy();
    expect(JSON.parse(String(posts()[0][1].body))).toEqual({ subscriptionId: 's-1', mode: 'renew' });
    const submit = screen.getByRole('button', { name: 'Izdaj fakturu' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    postResponse = () => json(created, 201);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(submit);
    await waitFor(() => expect(posts().length).toBe(2));
    expect(JSON.parse(String(posts()[1][1].body))).toEqual({ subscriptionId: 's-1', mode: 'renew', force: true });
    await waitFor(() => expect(push).toHaveBeenCalledWith('/invoices/inv-9'));
  });

  it.each([
    ['invoice_exists', 409, 'Faktura za taj period već postoji.'],
    ['seller_not_configured', 422, 'Podaci o izdavaocu nisu podešeni.'],
  ])('shows %s inline and keeps the dialog open', async (code, status, message) => {
    postResponse = () => json({ code, message }, status);
    renderDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Izdaj fakturu' }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(push).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
