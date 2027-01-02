import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('next/navigation', () => ({ usePathname: () => '/mcp-keys', useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
const copyText = vi.hoisted(() => vi.fn(async (_text: string) => true));
vi.mock('@/lib/clipboard', () => ({ copyText, selectElementText: vi.fn() }));

import McpKeysPage from '@/app/(dashboard)/mcp-keys/page';
import { navigationItems } from '@/components/DashboardSidebar';

const TOTP_LABEL = 'Kod iz aplikacije za autentifikaciju';
// Made up, and low in entropy so the secret scanner does not mistake it for a real key.
const SECRET = `mk_${'x'.repeat(43)}`;

const apiKey = (over: Record<string, unknown> = {}) => ({
  id: 'k-1',
  name: 'Claude na laptopu',
  keyPrefix: 'mk_abcdefgh',
  scope: ['read', 'write'],
  createdAt: '2026-12-01T08:00:00.000Z',
  expiresAt: '2027-03-01T08:00:00.000Z',
  revokedAt: null,
  lastUsedAt: null,
  status: 'active',
  ...over,
});

let roles = ['owner'];
let createStatus = 201;
let calls: { method: string; url: string; totp: string | null; body: unknown }[] = [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  // Keep the mocked session outside the refresh window while leaving async timers real.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-31T23:00:00.000Z'));
  roles = ['owner'];
  createStatus = 201;
  calls = [];
  copyText.mockClear();
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === '/api/auth/me') {
        return json({ id: 'o', email: 'o@x.rs', name: 'Probni Vlasnik', roles, permissions: [], expiresAt: '2027-01-01T00:00:00.000Z' });
      }
      const method = init.method ?? 'GET';
      calls.push({ method, url, totp: new Headers(init.headers).get('x-totp'), body: init.body ? JSON.parse(String(init.body)) : undefined });
      if (method === 'DELETE') return new Response(null, { status: 204 });
      if (method === 'POST') {
        return createStatus === 201
          ? json({ ...apiKey({ id: 'k-2', name: 'Novi alat', keyPrefix: SECRET.slice(0, 11), scope: ['read'] }), key: SECRET }, 201)
          : json({ code: 'totp_required', message: 'Kod nije tačan.' }, createStatus);
      }
      return json({ items: [apiKey(), apiKey({ id: 'k-0', name: 'Stari ključ', status: 'revoked', revokedAt: '2026-12-02T08:00:00.000Z' })] });
    })
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <McpKeysPage />
    </QueryClientProvider>
  );
  return client;
}

async function openList(code = '111111') {
  fireEvent.click(await screen.findByRole('button', { name: 'Prikaži ključeve' }));
  const dialog = screen.getByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText(TOTP_LABEL), { target: { value: code } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Potvrdi' }));
  return screen.findByRole('table', { name: 'MCP ključevi' });
}

async function fillCreate(code = '222222') {
  fireEvent.click(await screen.findByRole('button', { name: 'Novi ključ' }));
  const dialog = screen.getByRole('dialog', { name: 'Novi MCP ključ' });
  fireEvent.change(within(dialog).getByLabelText('Naziv'), { target: { value: 'Novi alat' } });
  fireEvent.change(within(dialog).getByLabelText(TOTP_LABEL), { target: { value: code } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Napravi ključ' }));
  return dialog;
}

describe('MCP keys page', () => {
  it('is an owner-only menu item', () => {
    expect(navigationItems.find((i) => i.href === '/mcp-keys')).toMatchObject({ label: 'MCP ključevi', role: 'owner' });
  });

  it('offers nothing to an operator who is not the owner', async () => {
    roles = ['support'];
    renderPage();
    expect(await screen.findByText('MCP ključeve pravi samo vlasnik.')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(calls).toEqual([]);
  });

  it('asks for a code before it lists, then shows each key with its state', async () => {
    renderPage();
    await screen.findByRole('button', { name: 'Prikaži ključeve' });
    expect(calls).toEqual([]);

    const table = await openList();
    expect(calls).toEqual([{ method: 'GET', url: '/api/admin/api-keys', totp: '111111', body: undefined }]);
    const active = within(table).getByRole('row', { name: /Claude na laptopu/ });
    expect(active).toHaveTextContent('mk_abcdefgh');
    expect(active).toHaveTextContent('read, write');
    expect(active).toHaveTextContent('01.03.2027');
    expect(active).toHaveTextContent('Aktivan');
    const revoked = within(table).getByRole('row', { name: /Stari ključ/ });
    expect(revoked).toHaveTextContent('Opozvan');
    expect(within(revoked).queryByRole('button')).not.toBeInTheDocument();
  });

  it('creates a key, shows it once with the instructions, and keeps it nowhere', async () => {
    const logged = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const client = renderPage();
    await openList();
    await fillCreate();

    const shown = await screen.findByRole('dialog', { name: 'Novi MCP ključ je napravljen' });
    expect(calls[1]).toEqual({
      method: 'POST',
      url: '/api/admin/api-keys',
      totp: '222222',
      body: { name: 'Novi alat', scope: ['read'], expiresInDays: 90 },
    });
    expect(within(shown).getByText(SECRET)).toBeInTheDocument();
    expect(shown).toHaveTextContent('https://mcp.ald1n.com/mcp');
    expect(shown).toHaveTextContent('claude mcp add --transport http');
    expect(shown).toHaveTextContent('Authorization: Bearer <ključ>');
    expect(shown).toHaveTextContent('claude.ai');
    fireEvent.click(within(shown).getByRole('button', { name: 'Kopiraj' }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith(SECRET));

    fireEvent.click(within(shown).getByRole('button', { name: 'Zatvori' }));
    expect(screen.queryByText(SECRET)).not.toBeInTheDocument();
    // The new row is there without a second GET: that would need another code.
    expect(screen.getByRole('row', { name: /Novi alat/ })).toBeInTheDocument();
    expect(calls).toHaveLength(2);

    const stored = JSON.stringify([{ ...window.localStorage }, { ...window.sessionStorage }, window.location.href]);
    expect(stored).not.toContain(SECRET);
    expect(JSON.stringify(client.getQueryCache().getAll().map((q) => q.state.data))).not.toContain(SECRET);
    expect(JSON.stringify(logged.map((spy) => spy.mock.calls))).not.toContain(SECRET);
  });

  it('keeps the form open and drops the used code when the server refuses it', async () => {
    createStatus = 401;
    renderPage();
    const dialog = await fillCreate();
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Kod nije tačan.');
    expect(within(dialog).getByLabelText(TOTP_LABEL)).toHaveValue('');
    expect(within(dialog).getByLabelText('Naziv')).toHaveValue('Novi alat');
  });

  it('will not submit without a scope or with a term outside 1 to 365 days', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Novi ključ' }));
    const dialog = screen.getByRole('dialog');
    const submit = within(dialog).getByRole('button', { name: 'Napravi ključ' });
    fireEvent.change(within(dialog).getByLabelText('Naziv'), { target: { value: 'Alat' } });
    fireEvent.change(within(dialog).getByLabelText(TOTP_LABEL), { target: { value: '333333' } });
    expect(submit).toBeEnabled();

    fireEvent.change(within(dialog).getByLabelText('Rok u danima'), { target: { value: '366' } });
    expect(submit).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText('Rok u danima'), { target: { value: '30' } });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /^read/ }));
    expect(submit).toBeDisabled();
  });

  it('revokes only after a confirmation and a code', async () => {
    renderPage();
    const table = await openList();
    fireEvent.click(within(table).getByRole('button', { name: 'Opozovi ključ Claude na laptopu' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Nastavi' }));
    expect(calls).toHaveLength(1);
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(TOTP_LABEL), { target: { value: '444444' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Potvrdi' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(calls[1]).toEqual({ method: 'DELETE', url: '/api/admin/api-keys/k-1', totp: '444444', body: undefined });
    const row = screen.getByRole('row', { name: /Claude na laptopu/ });
    expect(row).toHaveTextContent('Opozvan');
    expect(within(row).queryByRole('button')).not.toBeInTheDocument();
  });
});
