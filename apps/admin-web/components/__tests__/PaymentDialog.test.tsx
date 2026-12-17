import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PaymentDialog } from '@/components/PaymentDialog';

const client = { id: 'c-1', createdAt: '2026-10-01T10:00:00.000Z', name: 'Kafe Dunav', legalName: null, pib: null, registrationNumber: null, address: null, contactEmail: null, sefId: null, status: 'active', notes: null };
const invoice = (n: number, over: Record<string, unknown> = {}) => ({
  id: `inv-${n}`,
  number: `2026-0000${n}`,
  reference: '97123456789',
  clientId: 'c-1',
  clientName: 'Kafe Dunav',
  subscriptionId: 's-1',
  productKey: 'pos',
  periodStart: '2026-11-01',
  periodEnd: '2026-12-01',
  issueDate: '2026-10-20',
  dueDate: '2026-11-01',
  currency: 'RSD',
  netMinor: 100000,
  vatMinor: 20000,
  totalMinor: 120000,
  paidMinor: 20000,
  status: 'issued',
  overdue: false,
  sefStatus: 'failed',
  sefError: 'sef_not_configured',
  pdfStatus: 'failed',
  emailStatus: 'not_applicable',
  createdAt: '2026-10-20T10:00:00.000Z',
  ...over,
});
const created = {
  id: 'p-1', clientId: 'c-1', clientName: 'Kafe Dunav', amountMinor: 123456, allocatedMinor: 100000, currency: 'RSD', receivedOn: '2026-12-01',
  source: 'manual', bankLineId: null, reference: '', note: '', status: 'posted', reversedAt: null, reverseReason: null, allocations: [], createdAt: '2026-12-01T10:00:00.000Z',
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let fetchMock: ReturnType<typeof vi.fn>;
let postResponse: () => Response;
let invoicesNext: string | null;
let inv1Over: Record<string, unknown> = {};
const posts = () => fetchMock.mock.calls.filter(([u, init]) => String(u).startsWith('/api/admin/payments') && init?.method === 'POST');

beforeEach(() => {
  invoicesNext = null;
  inv1Over = {};
  postResponse = () => json(created, 201);
  fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const u = new URL(url, 'http://x');
    if (u.pathname === '/api/admin/clients') {
      const q = u.searchParams.get('q');
      if (q) return json({ items: [{ ...client, id: 'c-far', name: `Daleki ${q}` }], nextCursor: null });
      return json({ items: [client], nextCursor: null });
    }
    if (u.pathname === '/api/admin/clients/c-1') return json(client);
    if (u.pathname === '/api/admin/invoices') {
      return json({ items: [invoice(1, inv1Over), invoice(2, { currency: 'EUR' })], nextCursor: invoicesNext });
    }
    if (u.pathname === '/api/admin/payments' && init?.method === 'POST') return postResponse();
    return json({ code: 'not_found', message: 'nema' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderDialog(props: Partial<React.ComponentProps<typeof PaymentDialog>> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrap = (ui: ReactNode) => <QueryClientProvider client={qc}>{ui}</QueryClientProvider>;
  return render(wrap(<PaymentDialog onClose={vi.fn()} onCreated={vi.fn()} {...props} />));
}

describe('PaymentDialog', () => {
  it('posts the exact body, with the amount in minor units from 1.234,56', async () => {
    const onCreated = vi.fn();
    renderDialog({ onCreated, initialClientId: 'c-1' });
    // Only RSD invoices are offered while the currency is RSD (non-empty list: inv-1 shows, the EUR one does not).
    const alloc = await screen.findByLabelText('Raspoređeno na fakturu 2026-00001');
    expect(screen.queryByLabelText('Raspoređeno na fakturu 2026-00002')).toBeNull();
    fireEvent.change(screen.getByLabelText('Iznos'), { target: { value: '1.234,56' } });
    fireEvent.change(screen.getByLabelText('Datum uplate'), { target: { value: '2026-12-01' } });
    fireEvent.change(alloc, { target: { value: '1000,00' } });
    expect(screen.getByText('Neraspoređeno: 234,56 RSD')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Evidentiraj uplatu' }));
    await waitFor(() => expect(posts().length).toBe(1));
    expect(JSON.parse(String(posts()[0][1].body))).toEqual({
      clientId: 'c-1',
      amountMinor: 123456,
      currency: 'RSD',
      receivedOn: '2026-12-01',
      allocations: [{ invoiceId: 'inv-1', amountMinor: 100000 }],
    });
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
  });

  it('blocks submit while allocations exceed the amount and sends nothing', async () => {
    renderDialog({ initialClientId: 'c-1' });
    const alloc = await screen.findByLabelText('Raspoređeno na fakturu 2026-00001');
    fireEvent.change(screen.getByLabelText('Iznos'), { target: { value: '500' } });
    fireEvent.change(alloc, { target: { value: '600' } });
    expect(screen.getByText(/Raspoređeno je više od iznosa/)).toBeTruthy();
    const submit = screen.getByRole('button', { name: 'Evidentiraj uplatu' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.click(submit);
    expect(posts().length).toBe(0);
  });

  it('prefills the client and the open amount of the invoice from the URL parameters', async () => {
    renderDialog({ initialClientId: 'c-1', initialInvoiceId: 'inv-1' });
    // inv-1 total 1.200,00 minus 200,00 already paid.
    await waitFor(() => expect((screen.getByLabelText('Raspoređeno na fakturu 2026-00001') as HTMLInputElement).value).toBe('1.000,00'));
    expect((screen.getByLabelText('Iznos') as HTMLInputElement).value).toBe('1.000,00');
    expect((screen.getByLabelText('Klijent') as HTMLSelectElement).value).toBe('c-1');
  });

  it('prefills total minus paid minus credited', async () => {
    inv1Over = { creditedMinor: 30000 };
    renderDialog({ initialClientId: 'c-1', initialInvoiceId: 'inv-1' });
    // 1.200,00 total - 200,00 paid - 300,00 credited.
    await waitFor(() => expect((screen.getByLabelText('Raspoređeno na fakturu 2026-00001') as HTMLInputElement).value).toBe('700,00'));
  });

  it('sends one request on a double click', async () => {
    renderDialog({ initialClientId: 'c-1' });
    await screen.findByLabelText('Raspoređeno na fakturu 2026-00001');
    fireEvent.change(screen.getByLabelText('Iznos'), { target: { value: '100' } });
    const submit = screen.getByRole('button', { name: 'Evidentiraj uplatu' });
    act(() => {
      fireEvent.click(submit);
      fireEvent.click(submit);
    });
    await waitFor(() => expect(posts().length).toBe(1));
    expect(posts().length).toBe(1);
  });

  it('finds a client beyond the first page by asking the server, not by filtering the loaded page', async () => {
    renderDialog();
    await screen.findByRole('option', { name: 'Kafe Dunav' });
    fireEvent.change(screen.getByLabelText('Pretraga klijenata'), { target: { value: 'Zlatibor' } });
    expect(await screen.findByRole('option', { name: 'Daleki Zlatibor' })).toBeTruthy();
    const search = fetchMock.mock.calls.map(([u]) => new URL(String(u), 'http://x')).find((u) => u.searchParams.get('q') === 'Zlatibor');
    expect(search?.searchParams.get('status')).toBe('active');
  });

  it('shows the due date in the app date format', async () => {
    renderDialog({ initialClientId: 'c-1' });
    await screen.findByLabelText('Raspoređeno na fakturu 2026-00001');
    expect(screen.getByText('01.11.2026')).toBeTruthy();
  });

  it('says when the client has more open invoices than the picker loads', async () => {
    invoicesNext = 'more';
    renderDialog({ initialClientId: 'c-1' });
    expect(await screen.findByText(/više otvorenih faktura nego što je prikazano/i)).toBeTruthy();
  });

  it('shows the server message inline and stays open', async () => {
    postResponse = () => json({ code: 'over_allocation', message: 'Raspodela je veća od otvorenog iznosa.' }, 409);
    const onCreated = vi.fn();
    renderDialog({ initialClientId: 'c-1', onCreated });
    await screen.findByLabelText('Raspoređeno na fakturu 2026-00001');
    fireEvent.change(screen.getByLabelText('Iznos'), { target: { value: '100' } });
    fireEvent.click(screen.getByRole('button', { name: 'Evidentiraj uplatu' }));
    expect(await screen.findByText('Raspodela je veća od otvorenog iznosa.')).toBeTruthy();
    expect(onCreated).not.toHaveBeenCalled();
  });

  // Cash paid in EUR: the RSD amount is derived from the EUR amount and the NBS rate, and only that is allocated.
  describe('EUR cash', () => {
    const pickEur = () => fireEvent.change(screen.getByLabelText('Valuta'), { target: { value: 'EUR' } });
    const fill = (eur: string, rate: string) => {
      fireEvent.change(screen.getByLabelText('Iznos u EUR'), { target: { value: eur } });
      fireEvent.change(screen.getByLabelText('Kurs NBS (RSD za 1 EUR)'), { target: { value: rate } });
    };
    const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Evidentiraj uplatu' }));

    it('shows the rate field only for EUR and a live RSD preview', async () => {
      renderDialog({ initialClientId: 'c-1' });
      await screen.findByLabelText('Raspoređeno na fakturu 2026-00001');
      expect(screen.queryByLabelText('Kurs NBS (RSD za 1 EUR)')).toBeNull();
      pickEur();
      expect(screen.getByText('Iznos u dinarima: unesite iznos u EUR i kurs.')).toBeTruthy();
      fill('100', '117,2');
      expect(screen.getByText('Iznos u dinarima: 11.720,00 RSD')).toBeTruthy();
      // The same rounding as the API: half up to the para.
      fill('0,15', '64,1');
      expect(screen.getByText('Iznos u dinarima: 9,62 RSD')).toBeTruthy();
      fill('0,01', '118,5');
      expect(screen.getByText('Iznos u dinarima: 1,19 RSD')).toBeTruthy();
      fill('0,01', '117,4999');
      expect(screen.getByText('Iznos u dinarima: 1,17 RSD')).toBeTruthy();
    });

    it('allocates against RSD invoices with the derived amount and posts eurMinor and nbsRate, never amountMinor', async () => {
      postResponse = () => json({ ...created, eurMinor: 10000, nbsRate: '117.2000' }, 201);
      const onCreated = vi.fn();
      renderDialog({ onCreated, initialClientId: 'c-1' });
      const alloc = await screen.findByLabelText('Raspoređeno na fakturu 2026-00001');
      pickEur();
      // The RSD invoice stays offered, the EUR one never is.
      expect(screen.getByLabelText('Raspoređeno na fakturu 2026-00001')).toBeTruthy();
      expect(screen.queryByLabelText('Raspoređeno na fakturu 2026-00002')).toBeNull();
      fill('100', '117,2');
      fireEvent.change(screen.getByLabelText('Datum uplate'), { target: { value: '2026-12-01' } });
      fireEvent.change(alloc, { target: { value: '1000,00' } });
      expect(screen.getByText('Neraspoređeno: 10.720,00 RSD')).toBeTruthy();
      submit();
      await waitFor(() => expect(posts().length).toBe(1));
      expect(JSON.parse(String(posts()[0][1].body))).toEqual({
        clientId: 'c-1',
        currency: 'EUR',
        eurMinor: 10000,
        nbsRate: '117.2000',
        receivedOn: '2026-12-01',
        allocations: [{ invoiceId: 'inv-1', amountMinor: 100000 }],
      });
      await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    });

    it('blocks a split larger than the derived RSD amount and sends nothing', async () => {
      renderDialog({ initialClientId: 'c-1' });
      const alloc = await screen.findByLabelText('Raspoređeno na fakturu 2026-00001');
      pickEur();
      fill('0,15', '64,1');
      fireEvent.change(alloc, { target: { value: '10' } });
      expect(screen.getByText('Raspoređeno je više od iznosa za 0,38 RSD.')).toBeTruthy();
      expect((screen.getByRole('button', { name: 'Evidentiraj uplatu' }) as HTMLButtonElement).disabled).toBe(true);
      submit();
      expect(posts().length).toBe(0);
    });

    it.each([
      ['', 'Kurs je obavezan.'],
      ['49,9999', 'Kurs mora biti između 50 i 300 dinara za 1 EUR.'],
      ['300,0001', 'Kurs mora biti između 50 i 300 dinara za 1 EUR.'],
      ['117,12345', 'Kurs mora biti broj sa najviše 4 decimale (npr. 117,2000).'],
    ])('does not post with the rate %j and says why', async (rate, message) => {
      renderDialog({ initialClientId: 'c-1' });
      await screen.findByLabelText('Raspoređeno na fakturu 2026-00001');
      pickEur();
      fill('100', rate);
      submit();
      expect(await screen.findByText(message)).toBeTruthy();
      expect(posts().length).toBe(0);
    });

    it('shows the server message when the feature is switched off and stays open', async () => {
      postResponse = () => json({ code: 'eur_cash_disabled', message: 'Evidencija gotovinskih uplata u EUR nije uključena.' }, 422);
      const onCreated = vi.fn();
      renderDialog({ initialClientId: 'c-1', onCreated });
      await screen.findByLabelText('Raspoređeno na fakturu 2026-00001');
      pickEur();
      fill('100', '117,2');
      submit();
      expect(await screen.findByText('Evidencija gotovinskih uplata u EUR nije uključena.')).toBeTruthy();
      expect(onCreated).not.toHaveBeenCalled();
    });

    it('going back to RSD sends the plain amount and no EUR fields', async () => {
      renderDialog({ initialClientId: 'c-1' });
      await screen.findByLabelText('Raspoređeno na fakturu 2026-00001');
      pickEur();
      fill('100', '117,2');
      fireEvent.change(screen.getByLabelText('Valuta'), { target: { value: 'RSD' } });
      fireEvent.change(screen.getByLabelText('Iznos'), { target: { value: '50' } });
      fireEvent.change(screen.getByLabelText('Datum uplate'), { target: { value: '2026-12-01' } });
      submit();
      await waitFor(() => expect(posts().length).toBe(1));
      expect(JSON.parse(String(posts()[0][1].body))).toEqual({ clientId: 'c-1', amountMinor: 5000, currency: 'RSD', receivedOn: '2026-12-01', allocations: [] });
    });

    it('a prefilled legacy EUR invoice no longer switches the form to EUR cash', async () => {
      renderDialog({ initialClientId: 'c-1', initialInvoiceId: 'inv-2' });
      await screen.findByLabelText('Raspoređeno na fakturu 2026-00001');
      await new Promise((r) => setTimeout(r, 30));
      expect((screen.getByLabelText('Valuta') as HTMLSelectElement).value).toBe('RSD');
    });
  });
  it('shows the Serbian amount error and does not post a malformed amount', async () => {
    renderDialog({ initialClientId: 'c-1' });
    await screen.findByLabelText('Raspoređeno na fakturu 2026-00001');
    fireEvent.change(screen.getByLabelText('Iznos'), { target: { value: '12.345' } });
    fireEvent.click(screen.getByRole('button', { name: 'Evidentiraj uplatu' }));
    expect(await screen.findByText(/dvosmislen/)).toBeTruthy();
    expect(posts().length).toBe(0);
  });
});
