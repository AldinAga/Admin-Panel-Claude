import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 's-1' }),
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

import SubscriptionPage from '@/app/(dashboard)/subscriptions/[id]/page';

const CODE = 'ABCDEFGHJKMN';
const TOTP_LABEL = 'Kod iz aplikacije za autentifikaciju';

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
  effective: { modules: ['base'], limits: {}, grantDrifted: false },
};
const product = {
  id: 'p-1',
  createdAt: '2026-10-01T00:00:00.000Z',
  key: 'pos',
  name: 'Ugostiteljski POS',
  status: 'active',
  defaultExpiryMode: 'hard_lock',
  deliveryKinds: ['hosted'],
  leaseDays: 30,
  graceDays: 7,
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let fetchMock: ReturnType<typeof vi.fn>;
let permissions: string[];
let inviteResponse: () => Response;
const calls = (method: string, pathname: string) =>
  fetchMock.mock.calls.filter(([u, init]) => new URL(String(u), 'http://x').pathname === pathname && (init?.method ?? 'GET') === method);

beforeEach(() => {
  permissions = ['subscription.read', 'subscription.write', 'client.read'];
  inviteResponse = () => json({ code: CODE, expiresAt: '2026-10-16T10:00:00.000Z' }, 201);
  fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const p = new URL(url, 'http://x').pathname;
    const method = init?.method ?? 'GET';
    if (p === '/api/auth/me') {
      return json({ id: 'o', email: 'o@x', name: 'O', roles: [], permissions, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    }
    if (p === '/api/admin/subscriptions/s-1/owner-invite' && method === 'POST') return inviteResponse();
    if (p === '/api/admin/subscriptions/s-1') return json(subscription);
    if (p === '/api/admin/clients/c-1') {
      return json({ id: 'c-1', createdAt: '2026-10-01T00:00:00.000Z', name: 'Klijent 1', legalName: null, pib: null, registrationNumber: null, address: null, contactEmail: null, sefId: null, status: 'active', notes: null });
    }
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

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { qc, ...render(<QueryClientProvider client={qc}>{<SubscriptionPage />}</QueryClientProvider>) };
}
const SLOW = { timeout: 3000 };

async function startInvite(email = 'vlasnik@example.com') {
  const view = renderPage();
  fireEvent.click(await screen.findByRole('button', { name: 'Pozivnica za vlasnika' }, SLOW));
  const emailDialog = await screen.findByRole('dialog', { name: 'Pozivnica za vlasnika' });
  fireEvent.change(within(emailDialog).getByLabelText('Email vlasnika'), { target: { value: email } });
  return { ...view, emailDialog };
}
async function confirmTotp(emailDialog: HTMLElement) {
  fireEvent.click(within(emailDialog).getByRole('button', { name: 'Nastavi' }));
  const totp = await screen.findByRole('dialog', { name: 'Potvrda pozivnice za vlasnika' });
  fireEvent.change(within(totp).getByLabelText(TOTP_LABEL), { target: { value: '123456' } });
  fireEvent.click(within(totp).getByRole('button', { name: 'Potvrdi' }));
  return totp;
}

describe('Pozivnica za vlasnika on the subscription page', () => {
  it('hides the action without subscription.write', async () => {
    permissions = ['subscription.read', 'client.read'];
    renderPage();
    await screen.findByRole('heading', { name: /Ugostiteljski POS/ }, SLOW);
    expect(screen.queryByRole('button', { name: 'Pozivnica za vlasnika' })).toBeNull();
  });

  it('asks for a valid e-mail before it asks for the code', async () => {
    const { emailDialog } = await startInvite('nije-mejl');
    fireEvent.click(within(emailDialog).getByRole('button', { name: 'Nastavi' }));
    expect(await within(emailDialog).findByText('Unesite ispravnu email adresu.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Potvrda pozivnice za vlasnika' })).toBeNull();
    expect(calls('POST', '/api/admin/subscriptions/s-1/owner-invite')).toHaveLength(0);
  });

  it('sends the e-mail with a fresh TOTP and shows the code once, grouped 4+4+4, valid 72 h', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    const { emailDialog } = await startInvite();
    // Nothing is sent before the second factor is proved.
    expect(calls('POST', '/api/admin/subscriptions/s-1/owner-invite')).toHaveLength(0);
    await confirmTotp(emailDialog);

    const secret = await screen.findByRole('dialog', { name: 'Pozivnica za vlasnika' }, SLOW);
    expect(within(secret).getByText('ABCD-EFGH-JKMN')).toBeInTheDocument();
    expect(within(secret).getByText(/važi 72 sata/)).toBeInTheDocument();
    expect(within(secret).getByText(/vlasnik@example.com/)).toBeInTheDocument();
    const post = calls('POST', '/api/admin/subscriptions/s-1/owner-invite')[0];
    expect(post[1].headers['X-TOTP']).toBe('123456');
    expect(JSON.parse(String(post[1].body))).toEqual({ email: 'vlasnik@example.com' });

    await act(async () => {
      fireEvent.click(within(secret).getByRole('button', { name: 'Kopiraj' }));
    });
    // The dashes are purely visual: the clipboard gets exactly what the API returned.
    expect(writeText).toHaveBeenCalledWith(CODE);
  });

  it('after close and a refetch the code is gone from the DOM, the query cache and the mutation cache', async () => {
    const { qc, emailDialog } = await startInvite();
    await confirmTotp(emailDialog);
    const secret = await screen.findByRole('dialog', { name: 'Pozivnica za vlasnika' }, SLOW);
    expect(within(secret).getByText('ABCD-EFGH-JKMN')).toBeInTheDocument();

    fireEvent.click(within(secret).getByRole('button', { name: 'Zatvori' }));
    expect(document.body.textContent).not.toContain('ABCD-EFGH-JKMN');
    expect(document.body.textContent).not.toContain(CODE);

    const before = calls('GET', '/api/admin/subscriptions/s-1').length;
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['subscriptions'] });
    });
    expect(calls('GET', '/api/admin/subscriptions/s-1').length).toBeGreaterThan(before);
    expect(document.body.textContent).not.toContain(CODE);
    expect(JSON.stringify(qc.getQueryCache().getAll().map((q) => q.state.data))).not.toContain(CODE);
    expect(JSON.stringify(qc.getMutationCache().getAll().map((m) => m.state.data))).not.toContain(CODE);
  });

  it('keeps the code dialog open on a wrong TOTP and shows the API message', async () => {
    inviteResponse = () => json({ code: 'totp_required', message: 'Pogrešan kod.' }, 401);
    const { emailDialog } = await startInvite();
    const totp = await confirmTotp(emailDialog);
    expect(await within(totp).findByText('Pogrešan kod.')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Potvrda pozivnice za vlasnika' })).toBeInTheDocument();
  });

  it('sends a single request when the code is confirmed twice', async () => {
    const { emailDialog } = await startInvite();
    fireEvent.click(within(emailDialog).getByRole('button', { name: 'Nastavi' }));
    const totp = await screen.findByRole('dialog', { name: 'Potvrda pozivnice za vlasnika' });
    fireEvent.change(within(totp).getByLabelText(TOTP_LABEL), { target: { value: '123456' } });
    const form = within(totp).getByRole('button', { name: 'Potvrdi' }).closest('form') as HTMLFormElement;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    await screen.findByRole('dialog', { name: 'Pozivnica za vlasnika' }, SLOW);
    await waitFor(() => expect(calls('POST', '/api/admin/subscriptions/s-1/owner-invite')).toHaveLength(1));
  });
});
