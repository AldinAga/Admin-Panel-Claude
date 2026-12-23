import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SubscriptionForm } from '@/components/SubscriptionForm';
import { ApiError } from '@/lib/api';
import type { Catalogue, Plan, SubscriptionDetail } from '@/lib/schemas';

const catalogue: Catalogue = {
  modules: [
    { key: 'base', name: 'Osnova', description: null, dependsOn: [], core: true, remoteToggle: true, deprecated: false },
    { key: 'kds', name: 'Kuhinjski ekran', description: null, dependsOn: [], core: false, remoteToggle: true, deprecated: false },
    { key: 'reports', name: 'Izveštaji', description: null, dependsOn: ['kds'], core: false, remoteToggle: true, deprecated: false },
    { key: 'fixed', name: 'Fiksni modul', description: null, dependsOn: [], core: false, remoteToggle: false, deprecated: false },
  ],
  limitTypes: [{ key: 'devices', name: 'Uređaji', unit: 'kom', deprecated: false }],
  manifests: [],
};

const plan = (over: Partial<Plan>): Plan => ({
  id: 'pl-1',
  createdAt: '2026-10-01T00:00:00.000Z',
  productId: 'p-1',
  name: 'Standard',
  modules: ['base', 'kds'],
  limits: { installations: 1, devices: 5 },
  priceMinor: 100000,
  currency: 'RSD',
  period: 'month',
  trialDays: 0,
  active: true,
  ...over,
});
const plans: Plan[] = [
  plan({}),
  plan({ id: 'pl-2', name: 'Pro', modules: ['base', 'kds', 'reports'], period: 'year' }),
  plan({ id: 'pl-old', name: 'Stari plan', active: false }),
];

const detail = (over: Partial<SubscriptionDetail> = {}): SubscriptionDetail => ({
  id: 's-1',
  createdAt: '2026-10-01T00:00:00.000Z',
  clientId: 'c-1',
  productId: 'p-1',
  planId: 'pl-1',
  extraModules: [],
  removedModules: [],
  limitOverrides: {},
  status: 'active',
  currentPeriodStart: '2026-10-01T00:00:00.000Z',
  currentPeriodEnd: '2026-11-01T10:30:00.000Z',
  cancelAt: null,
  effective: { modules: ['base', 'kds'], limits: { installations: 1, devices: 5 }, grantDrifted: false },
  ...over,
});

const okPreview = (over: Record<string, unknown> = {}) => ({
  ok: true,
  modules: ['base', 'kds'],
  limits: { installations: 1, devices: 5 },
  added: [],
  removed: [],
  limitsChanged: [],
  affectedInstallations: 0,
  grantDrifted: false,
  ...over,
});

let previewAnswer: () => unknown;
let fetchMock: ReturnType<typeof vi.fn>;
const previewBodies = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  previewAnswer = () => okPreview();
  fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify(previewAnswer()), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const save = () => screen.getByRole('button', { name: 'Sačuvaj' });
const SLOW = { timeout: 3000 };
const previewSettled = () => waitFor(() => expect(save()).toBeEnabled(), SLOW);
const pick = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

function renderEdit(onSubmit = vi.fn().mockResolvedValue(undefined), sub = detail()) {
  render(
    <SubscriptionForm catalogue={catalogue} plans={plans} clientId="c-1" subscription={sub} submitLabel="Sačuvaj" onSubmit={onSubmit} />,
  );
  return onSubmit;
}

describe('SubscriptionForm', () => {
  it('offers only active plans for a new subscription', () => {
    render(<SubscriptionForm catalogue={catalogue} plans={plans} clientId="c-1" submitLabel="Sačuvaj" onSubmit={vi.fn()} />);
    const options = within(screen.getByLabelText('Plan')).getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(expect.arrayContaining(['Standard', 'Pro']));
    expect(options.join('|')).not.toContain('Stari plan');
  });

  it('keeps showing the plan an existing subscription already sits on, even when it is no longer active', () => {
    renderEdit(undefined, detail({ planId: 'pl-old' }));
    expect(screen.getByLabelText('Plan')).toHaveValue('pl-old');
    // It is not offered as a destination for anyone else: the other inactive plans stay out.
    expect(within(screen.getByLabelText('Plan')).getAllByRole('option')).toHaveLength(3);
  });

  it('shows the reason for a refused preview and disables Sačuvaj (a dependency the API would refuse)', async () => {
    previewAnswer = () => ({ ok: false, code: 'module_dependency', detail: 'Modul "reports" zavisi od "kds".' });
    renderEdit();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Izabrani moduli zavise od modula koji nisu uključeni.'), SLOW);
    expect(save()).toBeDisabled();
  });

  it('keeps Sačuvaj disabled until the preview has answered, then enables it', async () => {
    renderEdit();
    expect(save()).toBeDisabled();
    await previewSettled();
  });

  it('does nothing on submit while the latest preview is not ok', async () => {
    previewAnswer = () => ({ ok: false, code: 'module_dependency', detail: 'x' });
    const onSubmit = renderEdit();
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument(), SLOW);
    fireEvent.submit(save().closest('form')!);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('asks about the form as it stands: extra and removed modules relative to the plan, and limit overrides', async () => {
    renderEdit();
    await previewSettled();
    fireEvent.click(screen.getByRole('switch', { name: /Izveštaji/ })); // extra
    fireEvent.click(screen.getByRole('switch', { name: /Kuhinjski ekran/ })); // refused: reports needs it
    fireEvent.change(screen.getByLabelText('Uređaji (kom)'), { target: { value: '8' } });
    await waitFor(() => {
      expect(previewBodies().at(-1)).toEqual({
        subscriptionId: 's-1',
        planId: 'pl-1',
        extraModules: ['reports'],
        removedModules: [],
        limitOverrides: { devices: 8 },
        status: 'active',
      });
    }, SLOW);
  });

  it('submits the delta against the plan, keeps an untouched period timestamp, and sends unlimited as null', async () => {
    const onSubmit = renderEdit();
    await previewSettled();
    fireEvent.click(screen.getByRole('switch', { name: /Kuhinjski ekran/ })); // removed
    fireEvent.click(screen.getByRole('checkbox', { name: 'Neograničeno (Instalacije)' }));
    await previewSettled();
    fireEvent.click(save());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({
      planId: 'pl-1',
      extraModules: [],
      removedModules: ['kds'],
      limitOverrides: { installations: null },
      status: 'active',
      // The end carries a time of day that the date input cannot show; unchanged, it must be sent back as it was.
      currentPeriodStart: '2026-10-01T00:00:00.000Z',
      currentPeriodEnd: '2026-11-01T10:30:00.000Z',
      // What the form loaded, so the server can refuse a save made on a stale view.
      expectedPeriodEnd: '2026-11-01T10:30:00.000Z',
      expectedPlanId: 'pl-1',
      expectedStatus: 'active',
    });
  });

  it('keeps the operator\'s module changes when the plan changes', async () => {
    renderEdit();
    await previewSettled();
    fireEvent.click(screen.getByRole('switch', { name: /Kuhinjski ekran/ })); // removed from Standard
    pick('Plan', 'pl-2'); // Pro also contains reports
    await waitFor(() => {
      const last = previewBodies().at(-1);
      expect(last).toMatchObject({ planId: 'pl-2', extraModules: [], removedModules: ['kds'] });
    }, SLOW);
  });

  it('turns a module on and off with a switch; the core switch cannot be turned off', async () => {
    renderEdit();
    await previewSettled();
    const core = screen.getByRole('switch', { name: /Osnova/ });
    expect(core).toBeChecked();
    expect(core).toBeDisabled();
    const reports = screen.getByRole('switch', { name: /Izveštaji/ });
    expect(reports).not.toBeChecked();
    fireEvent.click(reports);
    expect(reports).toBeChecked();
    fireEvent.click(reports);
    expect(reports).not.toBeChecked();
  });

  it('switching a module on switches its dependency on too, and the delta follows', async () => {
    // Pro grants kds and reports; start from a subscription without kds to see the dependency come along.
    renderEdit(undefined, detail({ removedModules: ['kds'], effective: { modules: ['base'], limits: {}, grantDrifted: false } }));
    await previewSettled();
    fireEvent.click(screen.getByRole('switch', { name: /Izveštaji/ }));
    expect(screen.getByRole('switch', { name: /Kuhinjski ekran/ })).toBeChecked();
    expect(screen.getByText(/uključen jer ga traži Izveštaji/)).toBeInTheDocument();
    await waitFor(() => {
      expect(previewBodies().at(-1)).toMatchObject({ extraModules: ['reports'], removedModules: [] });
    }, SLOW);
  });

  it('refuses to switch off a dependency of a switched-on module', async () => {
    renderEdit(undefined, detail({ effective: { modules: ['base', 'kds', 'reports'], limits: {}, grantDrifted: false } }));
    await previewSettled();
    fireEvent.click(screen.getByRole('switch', { name: /Kuhinjski ekran/ }));
    expect(screen.getByRole('switch', { name: /Kuhinjski ekran/ })).toBeChecked();
    expect(screen.getByRole('alert')).toHaveTextContent('Izveštaji');
  });

  it('a module that only the plan can change is locked and never part of the delta', async () => {
    const onSubmit = renderEdit();
    await previewSettled();
    const fixed = screen.getByRole('switch', { name: /Fiksni modul/ });
    expect(fixed).toBeDisabled();
    fireEvent.click(fixed);
    fireEvent.click(save());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ extraModules: [], removedModules: [] });
  });

  it('shows a module_not_remote_toggle refusal from the server as received', async () => {
    const message = 'Modul se menja samo kroz plan, ne po pretplati: "fixed".';
    const onSubmit = vi.fn().mockRejectedValue(new ApiError(422, 'module_not_remote_toggle', message));
    renderEdit(onSubmit);
    await previewSettled();
    fireEvent.click(save());
    expect(await screen.findByText(message)).toBeInTheDocument();
  });

  it('an ordinary save always carries the end and plan as loaded, even when the operator changed the plan', async () => {
    const onSubmit = renderEdit(undefined, detail({ currentPeriodEnd: '2026-11-01T10:30:00.000Z' }));
    await previewSettled();
    pick('Plan', 'pl-2');
    await previewSettled();
    fireEvent.click(save());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ planId: 'pl-2', expectedPeriodEnd: '2026-11-01T10:30:00.000Z', expectedPlanId: 'pl-1' });
  });

  it('an ordinary save carries the status as loaded (a PATCH that changes status must say what it saw)', async () => {
    const onSubmit = renderEdit(undefined, detail({ status: 'active' }));
    await previewSettled();
    pick('Status', 'suspended');
    fireEvent.change(screen.getByLabelText('Razlog (obavezno)'), { target: { value: 'Neplaćeno' } });
    await previewSettled();
    fireEvent.click(save());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ status: 'suspended', reason: 'Neplaćeno', expectedStatus: 'active' });
  });

  it('expectations are frozen at mount: a newer refetched prop does not make a stale save look fresh', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const props = { catalogue, plans, clientId: 'c-1', submitLabel: 'Sačuvaj', onSubmit };
    const { rerender } = render(<SubscriptionForm {...props} subscription={detail()} />);
    await previewSettled();
    // Someone else saved meanwhile and the page refetched: newer end, other plan, other status.
    rerender(
      <SubscriptionForm
        {...props}
        subscription={detail({ planId: 'pl-2', status: 'past_due', currentPeriodEnd: '2027-11-01T10:30:00.000Z' })}
      />,
    );
    fireEvent.change(screen.getByLabelText('Uređaji (kom)'), { target: { value: '9' } });
    await previewSettled();
    fireEvent.click(save());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      expectedPeriodEnd: '2026-11-01T10:30:00.000Z',
      expectedPlanId: 'pl-1',
      expectedStatus: 'active',
    });
  });

  it('a 409 status_changed shows the same reload message and stops further saves', async () => {
    const onSubmit = vi.fn().mockRejectedValue(new ApiError(409, 'status_changed', 'Status pretplate je u međuvremenu izmenjen.'));
    renderEdit(onSubmit);
    await previewSettled();
    fireEvent.change(screen.getByLabelText('Uređaji (kom)'), { target: { value: '9' } });
    await previewSettled();
    fireEvent.click(save());
    expect(await screen.findByText('Pretplata je u međuvremenu izmenjena. Učitajte stranicu ponovo.')).toBeInTheDocument();
    expect(save()).toBeDisabled();
  });

  it('a new subscription carries no expectations', async () => {
    const create = vi.fn().mockResolvedValue(undefined);
    render(<SubscriptionForm catalogue={catalogue} plans={plans} clientId="c-1" submitLabel="Napravi" onSubmit={create} />);
    pick('Plan', 'pl-1');
    const make = screen.getByRole('button', { name: 'Napravi' });
    await waitFor(() => expect(make).toBeEnabled(), SLOW);
    fireEvent.click(make);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0][0]).not.toHaveProperty('expectedPeriodEnd');
    expect(create.mock.calls[0][0]).not.toHaveProperty('expectedPlanId');
    expect(create.mock.calls[0][0]).not.toHaveProperty('expectedStatus');
  });

  it('a 409 period_changed on an ordinary save shows the reload message, keeps the typed input and stops further saves', async () => {
    const onSubmit = vi.fn().mockRejectedValue(new ApiError(409, 'period_changed', 'Kraj perioda je u međuvremenu izmenjen.'));
    renderEdit(onSubmit);
    await previewSettled();
    fireEvent.change(screen.getByLabelText('Uređaji (kom)'), { target: { value: '9' } });
    await previewSettled();
    fireEvent.click(save());
    expect(await screen.findByText('Pretplata je u međuvremenu izmenjena. Učitajte stranicu ponovo.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Učitaj ponovo' })).toBeInTheDocument();
    expect(screen.getByLabelText('Uređaji (kom)')).toHaveValue('9');
    expect(save()).toBeDisabled();
  });

  it('sends one request for a double submit', async () => {
    let finish!: () => void;
    const onSubmit = vi.fn().mockImplementation(() => new Promise<void>((r) => (finish = r)));
    renderEdit(onSubmit);
    await previewSettled();
    const form = save().closest('form')!;
    await act(async () => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    await act(async () => finish());
  });

  it('binds a period error to the end-of-period field and shows an unmapped one as received', async () => {
    const onSubmit = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(422, 'invalid_period', 'Kraj perioda mora biti posle početka perioda.'))
      .mockRejectedValueOnce(new ApiError(422, 'some_new_rule', 'Nova poruka sa servera.'));
    renderEdit(onSubmit);
    await previewSettled();
    fireEvent.click(save());
    const end = await screen.findByLabelText('Kraj perioda');
    await waitFor(() => expect(end).toHaveAttribute('aria-invalid', 'true'));
    expect(screen.getByText('Kraj perioda mora biti posle početka perioda.')).toBeInTheDocument();
    fireEvent.click(save());
    await waitFor(() => expect(screen.getByText('Nova poruka sa servera.')).toBeInTheDocument());
  });

  it('refuses an end date that is not after the start before asking anything', async () => {
    const onSubmit = renderEdit();
    await previewSettled();
    fireEvent.change(screen.getByLabelText('Kraj perioda'), { target: { value: '2026-09-01' } });
    fireEvent.click(save());
    expect(await screen.findByText('Kraj perioda mora biti posle početka perioda.')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('asks for confirmation before cancelling, and cancelling is not offered for a new subscription', async () => {
    const onSubmit = renderEdit();
    await previewSettled();
    pick('Status', 'cancelled');
    fireEvent.change(screen.getByLabelText('Razlog (obavezno)'), { target: { value: 'Klijent otkazao' } });
    await previewSettled();
    fireEvent.click(save());
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Otkaži pretplatu' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0].status).toBe('cancelled');
    expect(onSubmit.mock.calls[0][0].reason).toBe('Klijent otkazao');
  });

  describe('reason for a status change', () => {
    it('is not asked for until the status differs from the saved one, and never on a new subscription', async () => {
      renderEdit();
      expect(screen.queryByLabelText(/^Razlog/)).toBeNull();
      pick('Status', 'suspended');
      expect(screen.getByLabelText('Razlog (obavezno)')).toBeInTheDocument();
      pick('Status', 'active');
      expect(screen.queryByLabelText(/^Razlog/)).toBeNull();
    });

    it('is never asked for on a new subscription', () => {
      render(<SubscriptionForm catalogue={catalogue} plans={plans} clientId="c-1" submitLabel="Dodaj" onSubmit={vi.fn()} />);
      pick('Status', 'suspended');
      expect(screen.queryByLabelText(/^Razlog/)).toBeNull();
    });

    it('blocks suspending without a reason (nothing is sent), then sends it trimmed once typed', async () => {
      const onSubmit = renderEdit();
      await previewSettled();
      pick('Status', 'suspended');
      await previewSettled();
      fireEvent.click(save());
      expect(await screen.findByText('Unesite razlog.')).toBeInTheDocument();
      expect(onSubmit).not.toHaveBeenCalled();
      fireEvent.change(screen.getByLabelText('Razlog (obavezno)'), { target: { value: '  Neplaćeno  ' } });
      fireEvent.click(save());
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0][0]).toMatchObject({ status: 'suspended', reason: 'Neplaćeno' });
    });

    it('appears with the server message when the server answers reason_required to a form that did not ask', async () => {
      const onSubmit = vi.fn().mockRejectedValue(new ApiError(422, 'reason_required', 'Razlog je obavezan za suspenziju i otkazivanje pretplate.'));
      renderEdit(onSubmit, detail({ status: 'suspended' })); // stale: the saved status is unchanged, so no field yet
      await previewSettled();
      expect(screen.queryByLabelText(/^Razlog/)).toBeNull();
      fireEvent.click(save());
      const field = await screen.findByLabelText('Razlog (obavezno)');
      await waitFor(() => expect(field).toHaveAttribute('aria-invalid', 'true'));
      expect(screen.getByText('Razlog je obavezan za suspenziju i otkazivanje pretplate.')).toBeInTheDocument();
      fireEvent.click(save()); // the field is now required: nothing more is sent until it is filled
      expect(await screen.findByText('Unesite razlog.')).toBeInTheDocument();
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    it('is optional when reactivating: sent only when typed', async () => {
      const onSubmit = renderEdit(undefined, detail({ status: 'suspended' }));
      await previewSettled();
      pick('Status', 'active');
      expect(screen.getByLabelText('Razlog (nije obavezno)')).toBeInTheDocument();
      await previewSettled();
      fireEvent.click(save());
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('reason');
    });
  });

  it('does not offer "Otkazana" when creating', () => {
    render(<SubscriptionForm catalogue={catalogue} plans={plans} clientId="c-1" submitLabel="Sačuvaj" onSubmit={vi.fn()} />);
    expect(within(screen.getByLabelText('Status')).queryByRole('option', { name: 'Otkazana' })).toBeNull();
  });

  describe('Vrati vs Produži', () => {
    const DAY = 864e5;
    const running = new Date(Date.now() + 20 * DAY).toISOString();
    const lapsed = new Date(Date.now() - 3 * DAY).toISOString();

    it.each(['suspended', 'past_due'])(
      'a %s subscription with time left offers Vrati (status only, end untouched) and no Produži',
      async (status) => {
        const onSubmit = renderEdit(undefined, detail({ status, currentPeriodEnd: running }));
        expect(screen.queryByRole('button', { name: 'Produži' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Vrati' }));
        expect(screen.getByLabelText('Status')).toHaveValue('active');
        await previewSettled();
        fireEvent.click(save());
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
        expect(onSubmit.mock.calls[0][0]).toMatchObject({ status: 'active', currentPeriodEnd: running });
      },
    );

    it('a lapsed suspended subscription still offers Produži (a new period from today) and no Vrati', async () => {
      const onSubmit = renderEdit(undefined, detail({ status: 'suspended', currentPeriodEnd: lapsed }));
      expect(screen.queryByRole('button', { name: 'Vrati' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Produži' }));
      expect(screen.getByLabelText('Status')).toHaveValue('active');
      await previewSettled();
      fireEvent.click(save());
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0][0].currentPeriodEnd > new Date().toISOString()).toBe(true);
    });

    it('an active subscription in good standing offers neither', () => {
      renderEdit(undefined, detail({ status: 'active', currentPeriodEnd: running }));
      expect(screen.queryByRole('button', { name: 'Vrati' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Produži' })).toBeNull();
    });

    it('shows the server refusal extend_requires_active on the end-of-period field', async () => {
      const onSubmit = vi.fn().mockRejectedValue(new ApiError(409, 'extend_requires_active', 'Prvo vratite pretplatu.'));
      renderEdit(onSubmit, detail({ status: 'suspended', currentPeriodEnd: running }));
      await previewSettled();
      fireEvent.change(screen.getByLabelText('Kraj perioda'), { target: { value: '2099-01-01' } });
      fireEvent.click(save());
      await waitFor(() => expect(screen.getByLabelText('Kraj perioda')).toHaveAttribute('aria-invalid', 'true'));
    });
  });

  describe('Produži za period (early extension)', () => {
    const END = '2099-01-31T10:30:00.000Z';
    const quick = () => screen.getByRole('button', { name: 'Produži za period' });

    it('is disabled with a hint while any field has an unsaved edit, and enabled again once it is put back', () => {
      renderEdit(undefined, detail({ currentPeriodEnd: END }));
      expect(quick()).toBeEnabled();
      fireEvent.change(screen.getByLabelText('Plan'), { target: { value: 'pl-2' } });
      expect(quick()).toBeDisabled();
      expect(screen.getByText('Prvo sačuvajte izmene.')).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('Plan'), { target: { value: 'pl-1' } });
      expect(quick()).toBeEnabled();
      fireEvent.click(screen.getByLabelText('Neograničeno (Uređaji)'));
      expect(quick()).toBeDisabled();
    });

    it('shows old and new end, asks to confirm, then sends only the new end and the end and plan it saw (one plan period from the CURRENT end)', async () => {
      const onSubmit = renderEdit(undefined, detail({ currentPeriodEnd: END }));
      fireEvent.click(quick());
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('31.01.2099');
      expect(dialog).toHaveTextContent('28.02.2099'); // monthly plan, clamped to month end
      expect(onSubmit).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Potvrdi produženje' }));
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0][0]).toEqual({ currentPeriodEnd: '2099-02-28T10:30:00.000Z', expectedPeriodEnd: END, expectedPlanId: 'pl-1' });
    });

    it('cancelling the dialog sends nothing', async () => {
      const onSubmit = renderEdit(undefined, detail({ currentPeriodEnd: END }));
      fireEvent.click(quick());
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Otkaži' }));
      expect(onSubmit).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('a yearly plan moves the end by a year', async () => {
      const onSubmit = renderEdit(undefined, detail({ planId: 'pl-2', currentPeriodEnd: END }));
      fireEvent.click(quick());
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Potvrdi produženje' }));
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0][0].currentPeriodEnd).toBe('2100-01-31T10:30:00.000Z');
    });

    it('shows the stale-subscription message with a reload action when the quick extension is refused with period_changed', async () => {
      renderEdit(vi.fn().mockRejectedValue(new ApiError(409, 'period_changed', 'Kraj perioda je u međuvremenu izmenjen.')), detail({ currentPeriodEnd: END }));
      fireEvent.click(quick());
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Potvrdi produženje' }));
      expect(await screen.findByText('Pretplata je u međuvremenu izmenjena. Učitajte stranicu ponovo.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Učitaj ponovo' })).toBeInTheDocument();
    });

    it.each([
      ['suspended', END],
      ['trial', END],
      ['active', '2020-01-31T10:30:00.000Z'], // already lapsed: that is Produži, not an early extension
    ])('is not offered for a %s subscription ending %s', (status, end) => {
      renderEdit(undefined, detail({ status, currentPeriodEnd: end }));
      expect(screen.queryByRole('button', { name: 'Produži za period' })).toBeNull();
    });
  });

  it('sends the client for a new subscription and defaults the end of the period from the plan', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<SubscriptionForm catalogue={catalogue} plans={plans} clientId="c-9" submitLabel="Sačuvaj" onSubmit={onSubmit} />);
    expect(save()).toBeDisabled(); // no plan yet: nothing to preview
    fireEvent.change(screen.getByLabelText('Početak perioda'), { target: { value: '2026-01-31' } });
    pick('Plan', 'pl-1');
    expect(screen.getByLabelText('Kraj perioda')).toHaveValue('2026-02-28'); // monthly, clamped to month end
    pick('Plan', 'pl-2');
    expect(screen.getByLabelText('Kraj perioda')).toHaveValue('2027-01-31'); // yearly
    await previewSettled();
    expect(previewBodies().at(-1)).toEqual({
      clientId: 'c-9',
      planId: 'pl-2',
      extraModules: [],
      removedModules: [],
      limitOverrides: {},
      status: 'active',
    });
    fireEvent.click(save());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      planId: 'pl-2',
      currentPeriodStart: '2026-01-31T00:00:00.000Z',
      currentPeriodEnd: '2027-01-31T00:00:00.000Z',
    });
  });

  describe('default start date', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    // Belgrade is UTC+2 in October: 22:30 UTC on the 11th is already 00:30 on the 12th locally,
    // and the operator expects "today" to be the date on their own calendar.
    // The zone is pinned in vitest.config.ts, NOT here: setting process.env.TZ at runtime is silently
    // ignored by a Linux worker thread (it stays UTC), which made this test machine-dependent.
    it.each([
      ['just after local midnight', '2026-10-11T22:30:00.000Z', '2026-10-12'],
      ['just before local midnight', '2026-10-12T21:30:00.000Z', '2026-10-12'],
    ])('is the local date %s', (_label, now, expected) => {
      // Guard against a vacuous pass: if the runner ignored the pinned zone, local == UTC and the
      // "after midnight" case could not distinguish local from UTC dates at all.
      expect(new Date(now).getTimezoneOffset()).toBe(-120);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(now));
      render(<SubscriptionForm catalogue={catalogue} plans={plans} clientId="c-9" submitLabel="Sačuvaj" onSubmit={vi.fn()} />);
      expect(screen.getByLabelText('Početak perioda')).toHaveValue(expected);
    });
  });

  it('renders a cancelled subscription read-only: nothing enabled, no save, no preview request', () => {
    renderEdit(undefined, detail({ status: 'cancelled' }));
    const controls = [...screen.getAllByRole('switch'), ...screen.getAllByRole('checkbox'), ...screen.getAllByRole('textbox'), ...screen.getAllByRole('combobox')];
    expect(controls.length).toBeGreaterThan(0);
    for (const c of controls) expect(c).toBeDisabled();
    expect(screen.getByLabelText('Početak perioda')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Sačuvaj' })).toBeNull();
    expect(screen.getByText(/Otkazana pretplata je samo za čitanje/)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
