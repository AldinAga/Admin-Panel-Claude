import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'inv-1' }),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
const copyText = vi.fn(async (_t: string) => true);
vi.mock('@/lib/clipboard', () => ({ copyText: (t: string) => copyText(t), selectElementText: vi.fn() }));

import InvoiceDetailPage from '@/app/(dashboard)/invoices/[id]/page';

const detail = (over: Record<string, unknown> = {}) => ({
  id: 'inv-1',
  number: '2026-00042',
  reference: '32202600042',
  clientId: 'c-1',
  clientName: 'Klijent Jedan',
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
  paidMinor: 0,
  status: 'issued',
  overdue: false,
  sefStatus: 'failed',
  sefError: 'sef_not_configured',
  pdfStatus: 'failed',
  emailStatus: 'sent',
  createdAt: '2026-11-20T10:00:00.000Z',
  vatRateBp: 2000,
  vatNote: null,
  buyer: { name: 'Klijent Jedan doo', pib: '123456789', address: 'Ulica 1' },
  seller: { name: 'Prodavac doo', pib: '987654321', address: 'Ulica 2' },
  sefId: null,
  pdfError: 'pdf_not_configured',
  emailError: null,
  voidedAt: null,
  voidReason: null,
  paidAt: null,
  lines: [{ position: 1, description: 'Pretplata POS', quantity: 1, unitPriceMinor: 100000, netMinor: 100000 }],
  allocations: [{ paymentId: 'pay-1', amountMinor: 20000, receivedOn: '2026-11-25', paymentStatus: 'posted' }],
  notices: [{ kind: 'reminder', day: '2026-12-08', error: 'email_not_configured', createdAt: '2026-12-08T06:00:00.000Z' }],
  ...over,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let fetchMock: ReturnType<typeof vi.fn>;
let current: ReturnType<typeof detail>;
let permissions: string[];
let voidResponse: () => Response;
const posts = (suffix: string) =>
  fetchMock.mock.calls.filter(([u, init]) => String(u).endsWith(suffix) && init?.method === 'POST');

beforeEach(() => {
  copyText.mockClear();
  permissions = ['client.read', 'invoice.write'];
  current = detail();
  voidResponse = () => json(detail({ status: 'void', voidedAt: '2026-12-08T10:00:00.000Z', voidReason: 'greška' }));
  fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const u = new URL(url, 'http://x');
    const method = init?.method ?? 'GET';
    if (u.pathname === '/api/admin/invoices/inv-1' && method === 'GET') return json(current);
    if (u.pathname === '/api/admin/invoices/inv-1/void' && method === 'POST') return voidResponse();
    if (u.pathname === '/api/admin/invoices/inv-1/retry-delivery' && method === 'POST') return json(current);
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
      <InvoiceDetailPage />
    </QueryClientProvider>
  );
}

describe('InvoiceDetailPage', () => {
  it('shows the amounts, the lines, the parties and links to the payment', async () => {
    renderPage();
    expect(await screen.findByRole('heading', { name: /2026-00042/ })).toBeTruthy();
    const amounts = screen.getByRole('region', { name: 'Iznosi' });
    expect(within(amounts).getByText('1.000,00 RSD')).toBeTruthy(); // osnovica
    expect(within(amounts).getByText('200,00 RSD')).toBeTruthy(); // PDV
    expect(within(amounts).getByText(/PDV \(20 %\)/)).toBeTruthy();
    expect(within(amounts).getAllByText('1.200,00 RSD').length).toBe(2); // ukupno and preostalo (nothing paid yet)
    expect(screen.getByText('Pretplata POS')).toBeTruthy();
    expect(screen.getByText('Prodavac doo')).toBeTruthy();
    expect(screen.getByText('Klijent Jedan doo')).toBeTruthy();
    expect(screen.getByRole('link', { name: '25.11.2026' }).getAttribute('href')).toBe('/payments/pay-1');
    expect(screen.getByText(/Podsetnik · E-pošta nije podešena/)).toBeTruthy(); // the reminder's error, as a label
  });

  it('computes what is left from the paid amount', async () => {
    current = detail({ paidMinor: 20000 });
    renderPage();
    const amounts = await screen.findByRole('region', { name: 'Iznosi' });
    expect(within(amounts).getByText('1.000,00 RSD', { selector: '[data-field="preostalo"]' })).toBeTruthy();
  });

  it('shows the payment reference without the model, copies it alone, and gives the model its own copy button', async () => {
    renderPage();
    const reference = await screen.findByText('32-202600042');
    expect(reference.textContent).not.toContain('97');
    fireEvent.click(screen.getByRole('button', { name: 'Kopiraj poziv na broj' }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith('32-202600042'));
    expect(screen.getByText('97')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Kopiraj model' }));
    await waitFor(() => expect(copyText).toHaveBeenLastCalledWith('97'));
  });

  it('reports each copy button on its own row and clears the status after about two seconds', async () => {
    renderPage();
    await screen.findByText('32-202600042');
    const row = (label: string) => screen.getByText(label).closest('div') as HTMLElement;
    fireEvent.click(screen.getByRole('button', { name: 'Kopiraj model' }));
    await waitFor(() => expect(within(row('Model')).getByText('Kopirano')).toBeTruthy());
    expect(within(row('Poziv na broj')).queryByText('Kopirano')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Kopiraj poziv na broj' }));
    await waitFor(() => expect(within(row('Poziv na broj')).getByText('Kopirano')).toBeTruthy());
    expect(within(row('Model')).queryByText('Kopirano')).toBeNull();
    await waitFor(() => expect(screen.queryByText('Kopirano')).toBeNull(), { timeout: 3500 });
  });

  it('shows the payment code frozen on the invoice, and no row when an old invoice has none', async () => {
    current = detail({ seller: { name: 'Prodavac doo', paymentCode: '221' } });
    const { unmount } = renderPage();
    const row = (await screen.findByText('Šifra plaćanja')).closest('div') as HTMLElement;
    expect(within(row).getByText('221')).toBeTruthy();
    unmount();
    current = detail();
    renderPage();
    await screen.findByText('32-202600042');
    expect(screen.queryByText('Šifra plaćanja')).toBeNull();
  });

  it('explains where the model and the number go on a payment order', async () => {
    renderPage();
    const note = await screen.findByText(/u polje „model“.*u polje „poziv na broj“/);
    expect(note.textContent).toContain('97');
    expect(note.textContent).toContain('32-202600042');
    // No model-and-number string with a dash in it is offered anywhere (an IPS QR value has none).
    expect(screen.queryByText(/97\s*32-/)).toBeNull();
  });

  it('offers a retry only for failed channels and posts the channel', async () => {
    renderPage();
    await screen.findByText('2026-00042', { exact: false });
    // sef and pdf failed, email sent.
    expect(await screen.findByRole('button', { name: 'Pošalji ponovo: SEF' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Pošalji ponovo: PDF' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pošalji ponovo: E-pošta' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Pošalji ponovo: SEF' }));
    await waitFor(() => expect(posts('/retry-delivery').length).toBe(1));
    expect(JSON.parse(String(posts('/retry-delivery')[0][1].body))).toEqual({ channel: 'sef' });
  });

  it('hides retry without invoice.write', async () => {
    permissions = ['client.read'];
    renderPage();
    await screen.findByText('Pretplata POS');
    expect(screen.queryByRole('button', { name: /Pošalji ponovo/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Storniraj' })).toBeNull();
  });

  it('hides void for a paid invoice, a SEF-sent one or one with payments; shows it for a clean issued one', async () => {
    current = detail({ status: 'paid', paidMinor: 120000, paidAt: '2026-11-25T10:00:00.000Z' });
    const first = renderPage();
    await screen.findByText('Pretplata POS');
    expect(screen.queryByRole('button', { name: 'Storniraj' })).toBeNull();
    first.unmount();

    current = detail({ sefStatus: 'sent' });
    const second = renderPage();
    await screen.findByText('Pretplata POS');
    expect(screen.queryByRole('button', { name: 'Storniraj' })).toBeNull();
    second.unmount();

    current = detail({ paidMinor: 20000 });
    const third = renderPage();
    await screen.findByText('Pretplata POS');
    expect(screen.queryByRole('button', { name: 'Storniraj' })).toBeNull();
    third.unmount();

    current = detail({ paidMinor: 0, allocations: [] });
    renderPage();
    expect(await screen.findByRole('button', { name: 'Storniraj' })).toBeTruthy();
  });

  it('links "Evidentiraj uplatu" with the client and invoice ids', async () => {
    renderPage();
    const link = await screen.findByRole('link', { name: 'Evidentiraj uplatu' });
    expect(link.getAttribute('href')).toBe('/payments?new=1&clientId=c-1&invoiceId=inv-1');
  });

  it('voids with the reason, then asks for a TOTP and sends it in X-TOTP', async () => {
    current = detail({ paidMinor: 0, allocations: [] });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Storniraj' }));
    fireEvent.change(screen.getByLabelText('Razlog storniranja'), { target: { value: 'Pogrešan iznos' } });
    fireEvent.click(screen.getByRole('button', { name: 'Nastavi' }));
    expect(posts('/void').length).toBe(0); // nothing sent before the code
    fireEvent.change(await screen.findByLabelText('Kod iz aplikacije za autentifikaciju'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Potvrdi' }));
    await waitFor(() => expect(posts('/void').length).toBe(1));
    const [, init] = posts('/void')[0];
    expect(JSON.parse(String(init.body))).toEqual({ reason: 'Pogrešan iznos' });
    expect((init.headers as Record<string, string>)['X-TOTP']).toBe('123456');
  });

  it('shows the server refusal inline when the invoice turns out to be locked', async () => {
    current = detail({ paidMinor: 0, allocations: [] });
    voidResponse = () => json({ code: 'invoice_locked', message: 'Faktura je već poslata u SEF.' }, 409);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Storniraj' }));
    fireEvent.change(screen.getByLabelText('Razlog storniranja'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Nastavi' }));
    fireEvent.change(await screen.findByLabelText('Kod iz aplikacije za autentifikaciju'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Potvrdi' }));
    expect(await screen.findByText('Faktura je već poslata u SEF.')).toBeTruthy();
    // The dialog is gone: a new code cannot fix a locked invoice.
    expect(screen.queryByLabelText('Kod iz aplikacije za autentifikaciju')).toBeNull();
  });

  it('shows 403 as no permission', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      String(url).includes('/api/auth/me')
        ? json({ id: 'o', email: 'o@x', name: 'O', roles: [], permissions, expiresAt: '2099-01-01T00:00:00.000Z' })
        : json({ code: 'forbidden', message: 'zabranjeno' }, 403)
    );
    renderPage();
    expect(await screen.findByText('Nemate dozvolu')).toBeTruthy();
  });

  it('renders API text as text, never as markup', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    current = detail({
      clientName: evil,
      sefError: evil,
      lines: [{ position: 1, description: evil, quantity: 1, unitPriceMinor: 100000, netMinor: 100000 }],
      buyer: { name: evil },
    });
    renderPage();
    await screen.findAllByText(evil);
    expect(document.querySelector('img')).toBeNull();
  });
});

describe('InvoiceDetailPage retry safety', () => {
  const retryBody = () => JSON.parse(String(posts('/retry-delivery')[0][1].body));

  it('asks before resending a SEF invoice whose outcome is unknown, and sends confirmDuplicateRisk only after the yes', async () => {
    current = detail({ sefError: 'outcome_unknown' });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Pošalji ponovo: SEF' }));
    const dialog = await screen.findByRole('dialog', { name: /SEF/ });
    expect(within(dialog).getByText(/duplikat/i)).toBeTruthy();
    expect(posts('/retry-delivery').length).toBe(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Pošalji ipak' }));
    await waitFor(() => expect(posts('/retry-delivery').length).toBe(1));
    expect(retryBody()).toEqual({ channel: 'sef', confirmDuplicateRisk: true });
  });

  it('sends nothing when the unknown-outcome warning is cancelled', async () => {
    current = detail({ sefError: 'outcome_unknown' });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Pošalji ponovo: SEF' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Otkaži' }));
    await new Promise((r) => setTimeout(r, 30));
    expect(posts('/retry-delivery').length).toBe(0);
    expect(screen.queryByRole('dialog', { name: /SEF/ })).toBeNull();
  });

  it('does not add confirmDuplicateRisk for other errors or other channels', async () => {
    current = detail({ sefError: 'provider_error', pdfError: 'pdf_not_configured' });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Pošalji ponovo: PDF' }));
    await waitFor(() => expect(posts('/retry-delivery').length).toBe(1));
    expect(retryBody()).toEqual({ channel: 'pdf' });
  });

  it('labels provider_error in Serbian', async () => {
    current = detail({ sefError: 'provider_error' });
    renderPage();
    expect(await screen.findByText('Greška dobavljača')).toBeTruthy();
    expect(screen.queryByText('provider_error')).toBeNull();
  });

  it('gives the unknown-outcome hint of the channel it belongs to', async () => {
    current = detail({
      sefError: 'outcome_unknown',
      emailStatus: 'failed',
      emailError: 'outcome_unknown',
      notices: [{ kind: 'reminder', day: '2026-12-08', error: 'outcome_unknown', createdAt: '2026-12-08T06:00:00.000Z' }],
    });
    renderPage();
    const table = await screen.findByRole('table', { name: 'Kanali isporuke' });
    expect(within(table).getByText('Ishod nepoznat, proverite u SEF-u')).toBeTruthy();
    expect(within(table).getByText(/Ishod nepoznat, proverite dnevnik slanja/)).toBeTruthy();
    const reminder = screen.getByText(/Podsetnik · Ishod nepoznat/);
    expect(reminder.textContent).toContain('dnevnik slanja');
    expect(reminder.textContent).not.toContain('SEF');
  });

  it('sends one retry on a double click', async () => {
    renderPage();
    const button = await screen.findByRole('button', { name: 'Pošalji ponovo: PDF' });
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    await waitFor(() => expect(posts('/retry-delivery').length).toBe(1));
  });

  it('offers no retry on a void invoice', async () => {
    current = detail({ status: 'void', voidedAt: '2026-12-08T10:00:00.000Z', voidReason: 'x' });
    renderPage();
    await screen.findByText('Pretplata POS');
    expect(screen.queryByRole('button', { name: /Pošalji ponovo/ })).toBeNull();
  });

  it('hides party keys it has no label for', async () => {
    current = detail({ buyer: { name: 'Klijent Jedan doo', internalFlag: 'tajna-vrednost' } });
    renderPage();
    await screen.findByText('Klijent Jedan doo');
    expect(screen.queryByText('tajna-vrednost')).toBeNull();
  });
});
