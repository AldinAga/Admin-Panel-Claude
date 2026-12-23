import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

let routeParams: Record<string, string> = { id: 'i-1' };
vi.mock('next/navigation', () => ({
  useParams: () => routeParams,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import InstallationPage from '@/app/(dashboard)/installations/[id]/page';
import SubscriptionPage from '@/app/(dashboard)/subscriptions/[id]/page';
import { formatDateTime } from '@/lib/format';

const CODE = 'ABCDEFGHJK';
const TOTP_LABEL = 'Kod iz aplikacije za autentifikaciju';

const product = {
  id: 'p-1',
  createdAt: '2026-10-01T00:00:00.000Z',
  key: 'pos',
  name: 'Ugostiteljski POS',
  status: 'active',
  defaultExpiryMode: 'hard_lock',
  deliveryKinds: ['on_prem'],
  leaseDays: 30,
  graceDays: 7,
};
const subscription = {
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
  currentPeriodEnd: '2026-11-01T00:00:00.000Z',
  cancelAt: null,
  effective: { modules: ['base'], limits: { installations: 3 }, grantDrifted: false },
};
const listItem = (over: Record<string, unknown> = {}) => ({
  id: 'i-1',
  subscriptionId: 's-1',
  clientId: 'c-1',
  clientName: 'Klijent 1',
  productKey: 'pos',
  kind: 'on_prem',
  name: 'Restoran Centar',
  status: 'active',
  version: '1.4.2',
  releaseChannel: 'stable',
  lastHeartbeatAt: '2026-10-10T09:30:00.000Z',
  createdAt: '2026-10-01T10:00:00.000Z',
  latestRevision: 5,
  latestValidUntil: '2026-11-01T00:00:00.000Z',
  ...over,
});
const license = (revision: number) => ({
  revision,
  issuedAt: `2026-10-0${revision}T08:00:00.000Z`,
  validUntil: `2026-11-0${revision}T08:00:00.000Z`,
  keyId: `key-${revision}`,
  subscriptionStatus: 'active',
  modules: ['base', 'kds'],
  limits: {},
  expiryMode: 'hard_lock',
});
const detail = (over: Record<string, unknown> = {}) => ({
  ...listItem(),
  publicKey: 'PUBKEY',
  activationCodeActive: false,
  // Deliberately unsorted: the page must order by revision itself.
  licenses: [license(2), license(5), license(3)],
  ...over,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fleet = {
  installationId: 'i-1', name: 'Kasa 1', clientId: 'c-1', clientName: 'Klijent 1', productId: 'p-1', productKey: 'pos', kind: 'on_prem', status: 'active',
  version: '1.0.0', releaseChannel: 'stable', protocolVersion: null, lastHeartbeatAt: null, silentSince: null, lastBackupAt: null, lastUpdateResult: null,
  latestValidUntil: null, targetVersion: null, warnings: [],
};
let fetchMock: ReturnType<typeof vi.fn>;
let permissions: string[];
let current: Record<string, unknown>;
let revokeResponse: () => Response;
let installationRows: unknown[];
const calls = (method: string, pathname: string) =>
  fetchMock.mock.calls.filter(([u, init]) => new URL(String(u), 'http://x').pathname === pathname && (init?.method ?? 'GET') === method);

beforeEach(() => {
  routeParams = { id: 'i-1' };
  permissions = ['installation.read', 'installation.create', 'installation.revoke', 'subscription.read', 'client.read'];
  current = detail();
  installationRows = [];
  revokeResponse = () => json({ id: 'i-1', status: 'revoked' });
  fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const u = new URL(url, 'http://x');
    const method = init?.method ?? 'GET';
    const p = u.pathname;
    if (p === '/api/auth/me') {
      return json({
        id: 'o',
        email: 'o@x',
        name: 'O',
        roles: [],
        permissions,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    if (p === '/api/admin/installations/i-1' && method === 'GET') return json(current);
    if (p === '/api/admin/installations/i-1/revoke' && method === 'POST') {
      const res = revokeResponse();
      if (res.ok) current = detail({ status: 'revoked' });
      return res;
    }
    if (p === '/api/admin/installations' && method === 'GET') return json({ items: installationRows, nextCursor: null });
    if (p === '/api/admin/subscriptions/s-1/installations' && method === 'POST') {
      installationRows = [listItem({ id: 'i-9', name: 'Nova', status: 'pending' })];
      return json(
        {
          id: 'i-9',
          subscriptionId: 's-1',
          kind: 'on_prem',
          name: 'Nova',
          status: 'pending',
          createdAt: '2026-10-12T10:00:00.000Z',
          activationCode: CODE,
          activationCodeExpiresAt: '2026-10-15T10:00:00.000Z',
        },
        201
      );
    }
    if (p === '/api/admin/installations/i-1/heartbeats') return json({ items: [], nextCursor: null });
    if (p === '/api/admin/installations/i-1/heartbeats/daily') return json({ days: 30, points: [] });
    if (p === '/api/admin/fleet/i-1') return json(fleet);
    if (p === '/api/admin/subscriptions/s-1') return json(subscription);
    if (p === '/api/admin/clients/c-1') return json({ id: 'c-1', createdAt: '2026-10-01T00:00:00.000Z', name: 'Klijent 1', legalName: null, pib: null, registrationNumber: null, address: null, contactEmail: null, sefId: null, status: 'active', notes: null });
    if (p === '/api/admin/products/p-1') return json(product);
    if (p === '/api/admin/products/p-1/catalogue') return json({ modules: [], limitTypes: [], manifests: [] });
    if (p === '/api/admin/products/p-1/plans') return json({ items: [], nextCursor: null });
    if (p === '/api/admin/subscriptions/preview') return json({ ok: true, modules: [], limits: {}, added: [], removed: [], limitsChanged: [], affectedInstallations: 0, grantDrifted: false });
    return json({ code: 'not_found', message: 'nema' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderWith(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { qc, ...render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>) };
}
const SLOW = { timeout: 3000 };

describe('InstallationPage', () => {
  it('shows the installation data and its licences newest revision first, even from an unsorted response', async () => {
    renderWith(<InstallationPage />);
    expect(await screen.findByRole('heading', { name: 'Restoran Centar' })).toBeInTheDocument();
    expect(screen.getByText('1.4.2')).toBeInTheDocument();
    expect(screen.getByText('stable')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Klijent 1' })).toHaveAttribute('href', '/clients/c-1');

    const rows = within(screen.getByRole('table', { name: 'Licence' })).getAllByRole('row').slice(1);
    expect(rows.map((r) => within(r).getAllByRole('cell')[0].textContent)).toEqual(['5', '3', '2']);
    expect(within(rows[0]).getByText('key-5')).toBeInTheDocument();
    expect(within(rows[0]).getByText('base, kds')).toBeInTheDocument();
    expect(screen.queryByText('Aktivacioni kod je aktivan')).toBeNull();
  });

  it('offers "Promeni kanal" only with release.target, and PATCHes the chosen channel', async () => {
    permissions = ['installation.read'];
    const first = renderWith(<InstallationPage />);
    await screen.findByRole('heading', { name: 'Restoran Centar' });
    expect(screen.queryByRole('button', { name: 'Promeni kanal' })).toBeNull();
    first.unmount();

    permissions = ['installation.read', 'release.target'];
    const patch = vi.fn();
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (new URL(url, 'http://x').pathname === '/api/admin/installations/i-1/channel') {
        patch(init?.method, init?.body);
        return json({ id: 'i-1', releaseChannel: 'beta' });
      }
      return base(url, init);
    });
    renderWith(<InstallationPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Promeni kanal' }, SLOW));
    fireEvent.change(screen.getByLabelText('Kanal izdanja'), { target: { value: 'beta' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('PATCH', JSON.stringify({ channel: 'beta' })));
  });

  it('shows how often a revision was re-signed since it was issued, and nothing for one that was not', async () => {
    current = detail({ licenses: [{ ...license(5), resigned: 41, lastSignedAt: '2026-10-07T08:00:00.000Z' }, license(3)] });
    renderWith(<InstallationPage />);
    const rows = within(await screen.findByRole('table', { name: 'Licence' })).getAllByRole('row').slice(1);
    expect(within(rows[0]).getByText(/ponovo potpisano 41×/)).toBeInTheDocument();
    expect(within(rows[1]).queryByText(/ponovo potpisano/)).toBeNull();
  });

  it('says so when an unused activation code exists', async () => {
    current = detail({ status: 'pending', activationCodeActive: true });
    renderWith(<InstallationPage />);
    expect(await screen.findByText('Aktivacioni kod je aktivan')).toBeInTheDocument();
  });

  it('hides the revoke action without installation.revoke and for an already revoked installation', async () => {
    permissions = ['installation.read'];
    const first = renderWith(<InstallationPage />);
    await screen.findByRole('heading', { name: 'Restoran Centar' });
    expect(screen.queryByRole('button', { name: 'Opozovi' })).toBeNull();
    first.unmount();

    permissions = ['installation.read', 'installation.revoke'];
    current = detail({ status: 'revoked' });
    renderWith(<InstallationPage />);
    await screen.findByRole('heading', { name: 'Restoran Centar' });
    expect(screen.queryByRole('button', { name: 'Opozovi' })).toBeNull();
  });

  async function startRevoke() {
    renderWith(<InstallationPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Opozovi' }, SLOW));
    const reasonDialog = await screen.findByRole('dialog', { name: 'Opoziv instalacije' });
    fireEvent.change(within(reasonDialog).getByLabelText('Razlog opoziva'), { target: { value: 'Klijent je raskinuo ugovor' } });
    fireEvent.click(within(reasonDialog).getByRole('button', { name: 'Nastavi' }));
    const totp = await screen.findByRole('dialog', { name: 'Potvrda opoziva instalacije' });
    fireEvent.change(within(totp).getByLabelText(TOTP_LABEL), { target: { value: '123456' } });
    return totp;
  }

  it('asks for a reason, then a fresh TOTP, and sends a single request when confirmed twice', async () => {
    const totp = await startRevoke();
    // Nothing is sent before the second factor is proved.
    expect(calls('POST', '/api/admin/installations/i-1/revoke')).toHaveLength(0);

    const confirm = within(totp).getByRole('button', { name: 'Potvrdi' });
    act(() => {
      fireEvent.submit(confirm.closest('form') as HTMLFormElement);
      fireEvent.submit(confirm.closest('form') as HTMLFormElement);
    });

    await waitFor(() => expect(calls('POST', '/api/admin/installations/i-1/revoke')).toHaveLength(1));
    const post = calls('POST', '/api/admin/installations/i-1/revoke')[0];
    expect(post[1].headers['X-TOTP']).toBe('123456');
    expect(JSON.parse(String(post[1].body))).toEqual({ reason: 'Klijent je raskinuo ugovor' });
    // The detail is re-read and no longer offers revocation.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Opozovi' })).toBeNull());
    expect(calls('POST', '/api/admin/installations/i-1/revoke')).toHaveLength(1);
  });

  it('requires a reason before asking for the code', async () => {
    renderWith(<InstallationPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Opozovi' }, SLOW));
    const reasonDialog = await screen.findByRole('dialog', { name: 'Opoziv instalacije' });
    fireEvent.click(within(reasonDialog).getByRole('button', { name: 'Nastavi' }));
    expect(await within(reasonDialog).findByText('Razlog je obavezan.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Potvrda opoziva instalacije' })).toBeNull();
  });

  it('shows already_revoked as its message and re-reads the installation', async () => {
    revokeResponse = () => {
      // Someone else revoked it first: the detail now says so.
      current = detail({ status: 'revoked' });
      return json({ code: 'already_revoked', message: 'Instalacija je već opozvana.' }, 409);
    };
    const totp = await startRevoke();
    const before = calls('GET', '/api/admin/installations/i-1').length;
    fireEvent.click(within(totp).getByRole('button', { name: 'Potvrdi' }));

    expect(await screen.findByText('Instalacija je već opozvana.')).toBeInTheDocument();
    await waitFor(() => expect(calls('GET', '/api/admin/installations/i-1').length).toBeGreaterThan(before));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Opozovi' })).toBeNull());
    expect(screen.queryByRole('dialog', { name: 'Potvrda opoziva instalacije' })).toBeNull();
  });

  it('keeps the code dialog open on a wrong TOTP', async () => {
    revokeResponse = () => json({ code: 'totp_required', message: 'Pogrešan kod.' }, 401);
    const totp = await startRevoke();
    fireEvent.click(within(totp).getByRole('button', { name: 'Potvrdi' }));
    expect(await within(totp).findByText('Pogrešan kod.')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Potvrda opoziva instalacije' })).toBeInTheDocument();
  });
});

describe('Nova instalacija on the subscription page', () => {
  beforeEach(() => {
    routeParams = { id: 's-1' };
  });

  it('offers only the delivery kinds the product allows', async () => {
    renderWith(<SubscriptionPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Nova instalacija' }, SLOW));
    const dialog = await screen.findByRole('dialog', { name: 'Nova instalacija' });
    const options = within(within(dialog).getByLabelText('Vrsta')).getAllByRole('option');
    expect(options.map((o) => (o as HTMLOptionElement).value)).toEqual(['on_prem']);
  });

  it('hides the action without installation.create', async () => {
    permissions = ['installation.read', 'subscription.read', 'client.read'];
    renderWith(<SubscriptionPage />);
    await screen.findByRole('heading', { name: 'Instalacije' }, SLOW);
    expect(screen.queryByRole('button', { name: 'Nova instalacija' })).toBeNull();
  });

  async function createOne(qc?: never) {
    void qc;
    const view = renderWith(<SubscriptionPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Nova instalacija' }, SLOW));
    const dialog = await screen.findByRole('dialog', { name: 'Nova instalacija' });
    fireEvent.change(within(dialog).getByLabelText('Naziv'), { target: { value: 'Nova' } });
    return { ...view, dialog };
  }

  it('shows the activation code once, grouped 5+5, copies it as issued, and leaves no trace in any cache', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    const { qc, dialog } = await createOne();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Napravi instalaciju' }));

    const secret = await screen.findByRole('dialog', { name: 'Aktivacioni kod' });
    expect(within(secret).getByText('ABCDE-FGHJK')).toBeInTheDocument();
    expect(within(secret).getByText(/važi 72 sata/)).toBeInTheDocument();
    const post = calls('POST', '/api/admin/subscriptions/s-1/installations')[0];
    expect(JSON.parse(String(post[1].body))).toEqual({ kind: 'on_prem', name: 'Nova' });

    await act(async () => {
      fireEvent.click(within(secret).getByRole('button', { name: 'Kopiraj' }));
    });
    // The separator is purely visual: the clipboard gets exactly what the API returned.
    expect(writeText).toHaveBeenCalledWith(CODE);

    // The list was re-read while the code was showing and does not carry it.
    await screen.findByText('Nova', { selector: 'a' });
    fireEvent.click(within(secret).getByRole('button', { name: 'Zatvori' }));
    expect(document.body.textContent).not.toContain('ABCDE-FGHJK');
    expect(document.body.textContent).not.toContain(CODE);

    const before = calls('GET', '/api/admin/installations').length;
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['installations'] });
    });
    expect(calls('GET', '/api/admin/installations').length).toBeGreaterThan(before);
    expect(document.body.textContent).not.toContain(CODE);
    expect(JSON.stringify(qc.getQueryCache().getAll().map((q) => q.state.data))).not.toContain(CODE);
    expect(JSON.stringify(qc.getMutationCache().getAll().map((m) => m.state.data))).not.toContain(CODE);
  });

  it('shows the activation code even when the list refetch after creating never settles', async () => {
    // A 401 during that refetch unloads the page; the code must already be on screen by then,
    // so creating must not wait for the refetch. Here the refetch simply never answers.
    const base = fetchMock.getMockImplementation()!;
    let created = false;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const p = new URL(url, 'http://x').pathname;
      const method = init?.method ?? 'GET';
      if (created && p === '/api/admin/installations' && method === 'GET') return new Promise<Response>(() => {});
      if (p === '/api/admin/subscriptions/s-1/installations' && method === 'POST') created = true;
      return base(url, init);
    });
    const { dialog } = await createOne();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Napravi instalaciju' }));
    const secret = await screen.findByRole('dialog', { name: 'Aktivacioni kod' }, SLOW);
    expect(within(secret).getByText('ABCDE-FGHJK')).toBeInTheDocument();
  });

  it('creates one installation when the form is submitted twice', async () => {
    const { dialog } = await createOne();
    const form = within(dialog).getByRole('button', { name: 'Napravi instalaciju' }).closest('form') as HTMLFormElement;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    await screen.findByRole('dialog', { name: 'Aktivacioni kod' });
    expect(calls('POST', '/api/admin/subscriptions/s-1/installations')).toHaveLength(1);
  });

  it('shows the API message when creation is refused', async () => {
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (new URL(url, 'http://x').pathname === '/api/admin/subscriptions/s-1/installations' && init?.method === 'POST') {
        return json({ code: 'installation_limit', message: 'Dostignut je najveći broj instalacija za ovu pretplatu (3).' }, 409);
      }
      return original(url, init);
    });
    const { dialog } = await createOne();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Napravi instalaciju' }));
    expect(await within(dialog).findByText(/Dostignut je najveći broj instalacija/)).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Aktivacioni kod' })).toBeNull();
  });
});

describe('InstallationPage health panel', () => {
  it('shows the heartbeat panel for a local installation', async () => {
    renderWith(<InstallationPage />);
    expect(await screen.findByRole('region', { name: 'Zdravlje instalacije' })).toBeInTheDocument();
    expect(await screen.findByText('Instalacija se još nije javila.')).toBeInTheDocument();
  });

  it('has no heartbeat panel for a hosted installation, which never heartbeats', async () => {
    current = detail({ kind: 'hosted' });
    renderWith(<InstallationPage />);
    await screen.findByRole('heading', { name: 'Restoran Centar' });
    expect(screen.queryByRole('region', { name: 'Zdravlje instalacije' })).toBeNull();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/heartbeats'))).toBe(false);
  });
});

// The verdict itself is the server's (admin-api e2e); the page must show it as sent, name the cause, and never
// decide a state of its own. Mutation: render the badge from `status` or from latestValidUntil, and these fail.
describe('InstallationPage licence state', () => {
  it.each([
    ['valid', 'Važi'],
    ['grace', 'Odlaganje'],
    ['expired', 'Istekla'],
    ['locked', 'Zaključana'],
  ])('shows %s as "%s" with the server\'s cause sentence and the licence dates', async (state, label) => {
    current = detail({
      licenceState: state,
      licenceCause: `Rečenica uzroka za ${state}.`,
      latestIssuedAt: '2026-10-10T08:00:00.000Z',
      latestGraceUntil: '2026-11-08T00:00:00.000Z',
    });
    renderWith(<InstallationPage />);
    const card = await screen.findByRole('region', { name: 'Stanje licence' });
    expect(within(card).getByText(label)).toHaveAttribute('data-licence-state', state);
    expect(within(card).getByText(`Rečenica uzroka za ${state}.`)).toBeInTheDocument();
    expect(within(card).getByText('Poslednja izdata revizija').nextSibling).toHaveTextContent('5');
    expect(within(card).getByText('Odlaganje traje do').nextSibling).toHaveTextContent(formatDateTime('2026-11-08T00:00:00.000Z'));
    expect(within(card).getByText(/ne zna koju reviziju gateway/)).toBeInTheDocument();
  });

  it('says so when no licence has been issued, instead of inventing a state', async () => {
    current = detail({ licenceState: null, licenceCause: null, latestRevision: null, latestValidUntil: null, licenses: [] });
    renderWith(<InstallationPage />);
    const card = await screen.findByRole('region', { name: 'Stanje licence' });
    expect(within(card).getByText('Bez licence')).toBeInTheDocument();
    expect(within(card).getByText('Instalacija još nema izdatu licencu.')).toBeInTheDocument();
  });
});
