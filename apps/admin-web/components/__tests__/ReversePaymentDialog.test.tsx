import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ReversePaymentDialog } from '@/components/ReversePaymentDialog';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const reversed = {
  id: 'p-1', clientId: 'c-1', clientName: 'K', amountMinor: 1000, allocatedMinor: 0, currency: 'RSD', receivedOn: '2026-12-01', source: 'manual',
  bankLineId: null, reference: '', note: '', status: 'reversed', reversedAt: '2026-12-02T10:00:00.000Z', reverseReason: 'Greška', allocations: [], createdAt: '2026-12-01T10:00:00.000Z',
};
let fetchMock: ReturnType<typeof vi.fn>;
let respond: () => Response;

beforeEach(() => {
  respond = () => json(reversed);
  fetchMock = vi.fn().mockImplementation(async () => respond());
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderDialog(onClose = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ReversePaymentDialog open paymentId="p-1" onClose={onClose} />
    </QueryClientProvider>
  );
  return onClose;
}

describe('ReversePaymentDialog', () => {
  it('shows that the subscription period is not rolled back', () => {
    renderDialog();
    expect(screen.getByText(/Period pretplate se ne vraća automatski\./)).toBeTruthy();
  });

  it('asks for the reason, then for a fresh code, and sends both', async () => {
    const onClose = renderDialog();
    fireEvent.change(screen.getByLabelText('Razlog poništenja'), { target: { value: 'Greška' } });
    fireEvent.click(screen.getByRole('button', { name: 'Nastavi' }));
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.change(await screen.findByLabelText('Kod iz aplikacije za autentifikaciju'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Potvrdi' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/admin/payments/p-1/reverse');
    expect(init.method).toBe('POST');
    expect(init.headers['X-TOTP']).toBe('123456');
    expect(JSON.parse(init.body)).toEqual({ reason: 'Greška' });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('tells the operator that the bank line becomes open again', () => {
    renderDialog();
    expect(screen.getByText(/stavka izvoda ponovo postaje otvorena/)).toBeTruthy();
  });

  it('closes and reports a 409 instead of asking for another code, and reloads the data', async () => {
    respond = () => json({ code: 'payment_reversed', message: 'Uplata je već poništena.' }, 409);
    const onClose = vi.fn();
    const onRefused = vi.fn();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    render(
      <QueryClientProvider client={qc}>
        <ReversePaymentDialog open paymentId="p-1" onClose={onClose} onRefused={onRefused} />
      </QueryClientProvider>
    );
    fireEvent.change(screen.getByLabelText('Razlog poništenja'), { target: { value: 'Greška' } });
    fireEvent.click(screen.getByRole('button', { name: 'Nastavi' }));
    fireEvent.change(await screen.findByLabelText('Kod iz aplikacije za autentifikaciju'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Potvrdi' }));
    await waitFor(() => expect(onRefused).toHaveBeenCalledWith('Uplata je već poništena.'));
    expect(onClose).toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalled();
  });

  it('keeps the code dialog open with the server message when the code is rejected', async () => {
    respond = () => json({ code: 'totp_required', message: 'Kod nije ispravan.' }, 401);
    const onClose = renderDialog();
    fireEvent.change(screen.getByLabelText('Razlog poništenja'), { target: { value: 'Greška' } });
    fireEvent.click(screen.getByRole('button', { name: 'Nastavi' }));
    fireEvent.change(await screen.findByLabelText('Kod iz aplikacije za autentifikaciju'), { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Potvrdi' }));
    expect(await screen.findByText('Kod nije ispravan.')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });
});
