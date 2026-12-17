import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PlanForm } from '@/components/PlanForm';
import { ApiError } from '@/lib/api';
import type { Catalogue, Plan } from '@/lib/schemas';

const catalogue: Catalogue = {
  modules: [
    { key: 'base', name: 'Osnova', description: null, dependsOn: [], core: true, remoteToggle: true, deprecated: false },
    { key: 'kds', name: 'Kuhinjski ekran', description: null, dependsOn: [], core: false, remoteToggle: true, deprecated: false },
  ],
  limitTypes: [
    { key: 'devices', name: 'Uređaji', unit: 'kom', deprecated: false },
    { key: 'old_cap', name: 'Stari limit', unit: null, deprecated: true },
  ],
  manifests: [],
};

const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('PlanForm', () => {
  it('sends 1.200,00 as priceMinor 120000, with unlimited only where Neograničeno is checked', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<PlanForm catalogue={catalogue} submitLabel="Sačuvaj" onSubmit={onSubmit} />);
    fill('Naziv', 'Standard');
    fill('Cena', '1.200,00');
    fireEvent.click(screen.getByRole('checkbox', { name: /Kuhinjski ekran/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Neograničeno (Uređaji)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({
      name: 'Standard',
      modules: ['kds'],
      limits: { installations: 1, devices: null },
      priceMinor: 120000,
      currency: 'RSD',
      period: 'month',
      trialDays: 0,
      active: true,
    });
    // A deprecated limit type nobody uses is not offered.
    expect(screen.queryByLabelText(/Stari limit/)).toBeNull();
  });

  it('starts a new plan with 1 installation and the catalogue limits empty, never silently unlimited', () => {
    render(<PlanForm catalogue={catalogue} submitLabel="Sačuvaj" onSubmit={vi.fn()} />);
    expect((screen.getByLabelText('Instalacije') as HTMLInputElement).value).toBe('1');
    expect((screen.getByRole('checkbox', { name: 'Neograničeno (Instalacije)' }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText('Uređaji (kom)') as HTMLInputElement).value).toBe('');
    expect((screen.getByRole('checkbox', { name: 'Neograničeno (Uređaji)' }) as HTMLInputElement).checked).toBe(false);
  });

  it.each([['Uređaji (kom)'], ['Instalacije']])(
    'refuses an empty %s with Neograničeno off, and sends nothing',
    (label) => {
      const onSubmit = vi.fn();
      render(<PlanForm catalogue={catalogue} submitLabel="Sačuvaj" onSubmit={onSubmit} />);
      fill('Naziv', 'Standard');
      fill('Cena', '10');
      fill('Uređaji (kom)', '5');
      fill(label, '');
      fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
      expect(onSubmit).not.toHaveBeenCalled();
      expect(screen.getByLabelText(label).getAttribute('aria-invalid')).toBe('true');
      expect(screen.getByText('Unesite broj ili označite Neograničeno.')).toBeTruthy();
    },
  );

  it('sends the installations limit, prefilled from the plan, and null only through its checkbox', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const plan: Plan = {
      id: 'pl-1', createdAt: '2026-10-01T00:00:00.000Z', productId: 'p-1', name: 'Pro', modules: [], limits: { installations: 4, devices: 2 },
      priceMinor: 1000, currency: 'RSD', period: 'month', trialDays: 0, active: true,
    };
    render(<PlanForm catalogue={catalogue} initial={plan} submitLabel="Sačuvaj" onSubmit={onSubmit} />);
    expect((screen.getByLabelText('Instalacije') as HTMLInputElement).value).toBe('4');
    fill('Instalacije', '12');
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0].limits.installations).toBe(12);
    const unlimited = screen.getByRole('checkbox', { name: 'Neograničeno (Instalacije)' });
    fireEvent.click(unlimited);
    // Checking it empties and disables the number, so the two cannot disagree.
    expect((screen.getByLabelText('Instalacije') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('Instalacije') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(onSubmit.mock.calls[1][0].limits.installations).toBeNull();
  });

  it('sends a typed limit as an integer', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<PlanForm catalogue={catalogue} submitLabel="Sačuvaj" onSubmit={onSubmit} />);
    fill('Naziv', 'Standard');
    fill('Cena', '10');
    fill('Uređaji (kom)', '5');
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ priceMinor: 1000, limits: { devices: 5 } });
  });

  it('shows a field error for an invalid amount and sends nothing', () => {
    const onSubmit = vi.fn();
    render(<PlanForm catalogue={catalogue} submitLabel="Sačuvaj" onSubmit={onSubmit} />);
    fill('Naziv', 'Standard');
    fill('Cena', '12.345');
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Cena').getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText(/dvosmislen/)).toBeTruthy();
  });

  it('rejects a limit that is not a whole number', () => {
    const onSubmit = vi.fn();
    render(<PlanForm catalogue={catalogue} submitLabel="Sačuvaj" onSubmit={onSubmit} />);
    fill('Naziv', 'Standard');
    fill('Cena', '10');
    fill('Uređaji (kom)', '2,5');
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Uređaji (kom)').getAttribute('aria-invalid')).toBe('true');
  });

  it('prefills an existing plan, showing a limit of null as Neograničeno checked', () => {
    const plan: Plan = {
      id: 'pl-1',
      createdAt: '2026-10-01T00:00:00.000Z',
      productId: 'p-1',
      name: 'Pro',
      modules: ['kds'],
      limits: { devices: null },
      priceMinor: 123456,
      currency: 'EUR',
      period: 'year',
      trialDays: 14,
      active: false,
    };
    render(<PlanForm catalogue={catalogue} initial={plan} submitLabel="Sačuvaj" onSubmit={vi.fn()} />);
    expect((screen.getByLabelText('Cena') as HTMLInputElement).value).toBe('1234,56');
    expect((screen.getByLabelText('Uređaji (kom)') as HTMLInputElement).value).toBe('');
    expect((screen.getByRole('checkbox', { name: 'Neograničeno (Uređaji)' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('Valuta') as HTMLSelectElement).value).toBe('EUR');
    expect((screen.getByLabelText('Probni dani') as HTMLInputElement).value).toBe('14');
    expect((screen.getByRole('checkbox', { name: /Aktivan/ }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('checkbox', { name: /Kuhinjski ekran/ }) as HTMLInputElement).checked).toBe(true);
  });

  it('offers only RSD for a new plan; an old EUR plan keeps showing its own currency', () => {
    const { unmount } = render(<PlanForm catalogue={catalogue} submitLabel="Sačuvaj" onSubmit={vi.fn()} />);
    const options = (screen.getByLabelText('Valuta') as HTMLSelectElement).options;
    expect([...options].map((o) => o.value)).toEqual(['RSD']);
    unmount();
    const legacy: Plan = {
      id: 'pl-2', createdAt: '2026-10-01T00:00:00.000Z', productId: 'p-1', name: 'Old', modules: [], limits: {},
      priceMinor: 100, currency: 'EUR', period: 'month', trialDays: 0, active: true,
    };
    render(<PlanForm catalogue={catalogue} initial={legacy} submitLabel="Sačuvaj" onSubmit={vi.fn()} />);
    expect([...(screen.getByLabelText('Valuta') as HTMLSelectElement).options].map((o) => o.value)).toEqual(['RSD', 'EUR']);
  });

  it('shows invalid_price under the price field and a module error as a form alert', async () => {
    const onSubmit = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(422, 'invalid_price', 'Cena je neispravna.'))
      .mockRejectedValueOnce(new ApiError(422, 'module_dependency', 'Modul "a" zahteva modul "b".'));
    render(<PlanForm catalogue={catalogue} submitLabel="Sačuvaj" onSubmit={onSubmit} />);
    fill('Naziv', 'Standard');
    fill('Cena', '10');
    fill('Uređaji (kom)', '5');
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    const err = await screen.findByText('Cena je neispravna.');
    expect(screen.getByLabelText('Cena').getAttribute('aria-describedby')).toBe(err.id);
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    expect(await screen.findByText('Modul "a" zahteva modul "b".')).toBeTruthy();
  });

  it('submits once when Sačuvaj is hit twice before React re-renders', async () => {
    let release: () => void = () => {};
    const onSubmit = vi.fn().mockReturnValue(new Promise<void>((r) => (release = r)));
    render(<PlanForm catalogue={catalogue} submitLabel="Sačuvaj" onSubmit={onSubmit} />);
    fill('Naziv', 'Standard');
    fill('Cena', '10');
    fill('Uređaji (kom)', '5');
    const save = screen.getByRole('button', { name: 'Sačuvaj' });
    act(() => {
      fireEvent.click(save);
      fireEvent.click(save);
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => expect((screen.getByRole('button', { name: 'Sačuvaj' }) as HTMLButtonElement).disabled).toBe(false));
  });
});
