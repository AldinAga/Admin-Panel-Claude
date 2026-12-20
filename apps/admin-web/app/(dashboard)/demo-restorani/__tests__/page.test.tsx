import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import DemoRestoraniPage from '../page';

const PASSWORD = 'one-time-Lozinka-77';
const PIN = '4821';
const ID = '3f2b8c1e-5d4a-4b7e-9c10-0a1b2c3d4e5f';
const tenant = (over: Record<string, unknown> = {}) => ({
  id: ID,
  name: 'Demo Konoba',
  slug: 'demo-konoba',
  locationId: 'loc-1',
  demoSeededAt: '2026-12-20T10:00:00.000Z',
  demoSeedVersion: 1,
  createdAt: '2026-12-19T08:00:00.000Z',
  ...over,
});
const credentials = (over: Record<string, unknown> = {}) => ({
  replayed: false,
  tenantId: ID,
  name: 'Demo Konoba',
  locationId: 'loc-1',
  ownerEmail: 'vlasnik@demo.test',
  password: PASSWORD,
  demoSeededAt: '2026-12-20T10:00:00.000Z',
  employees: [{ code: 'K1', name: 'Marko', role: 'konobar', pin: PIN }],
  ...over,
});
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

type Call = { method: string; url: string; headers: Record<string, string>; body?: string };
let calls: Call[];
let tenants: ReturnType<typeof tenant>[];
let config: unknown;
let configStatus: number;
let onPost: (call: Call) => Response | Promise<Response>;

beforeEach(() => {
  calls = [];
  tenants = [tenant()];
  config = { mail: { allowed: false, misconfigured: false }, fiscal: { blocked: false, reason: 'not_implemented' }, limit: { max: 5 } };
  configStatus = 200;
  onPost = () => json(201, credentials());
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const call: Call = {
        method: init.method ?? 'GET',
        url,
        headers: (init.headers ?? {}) as Record<string, string>,
        body: init.body as string | undefined,
      };
      calls.push(call);
      if (url === '/api/demo/config') {
        return configStatus === 200 ? json(200, config) : json(configStatus, { code: 'demo_not_configured', message: 'Demo administracija nije podešena' });
      }
      if (url === '/api/demo/tenants' && call.method === 'GET') return json(200, tenants);
      return onPost(call);
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DemoRestoraniPage />
    </QueryClientProvider>,
  );
}
const posts = () => calls.filter((c) => c.method !== 'GET');
const listReads = () => calls.filter((c) => c.method === 'GET' && c.url === '/api/demo/tenants').length;

describe('list', () => {
  it('shows a row with the DEMO badge as text, both dates in Belgrade time and the two actions', async () => {
    renderPage();
    const row = (await screen.findByText('Demo Konoba')).closest('li')!;
    expect(within(row).getByRole('status')).toHaveTextContent('DEMO');
    expect(row).toHaveTextContent('demo-konoba');
    expect(row).toHaveTextContent('Poslednji reset: 20.12.2026 11:00');
    expect(row).toHaveTextContent('Napravljen: 19.12.2026 09:00');
    expect(within(row).getByRole('button', { name: /^Resetuj/ })).toBeEnabled();
    expect(within(row).getByRole('button', { name: /^Obriši/ })).toBeEnabled();
  });

  it('shows the empty state with the create button', async () => {
    tenants = [];
    renderPage();
    expect(await screen.findByText('Nema demo restorana')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Napravi demo restoran' })).toBeEnabled();
    expect(screen.getByLabelText(/Naziv/)).toBeInTheDocument();
  });

  it('shows the block lines from config', async () => {
    renderPage();
    expect(await screen.findByText('E-mail iz demoa je isključen')).toBeInTheDocument();
    expect(screen.getByText('Push i webhook se u demou ne šalju.')).toBeInTheDocument();
    expect(screen.getByText('Fiskal u demou nije potvrđen kao blokiran')).toBeInTheDocument();
  });

  it('disables create with an explanation when the limit is reached', async () => {
    config = { mail: { allowed: false, misconfigured: false }, fiscal: { blocked: false, reason: 'not_implemented' }, limit: { max: 1 } };
    renderPage();
    expect(await screen.findByText(/Najveći broj demo restorana je 1/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Napravi demo restoran' })).toBeDisabled();
  });

  it('says "not configured" instead of crashing when the BFF has no cloud-api settings', async () => {
    configStatus = 503;
    renderPage();
    expect(await screen.findByText('Demo administracija nije podešena')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Napravi demo restoran' })).not.toBeInTheDocument();
  });
});

describe('create and the one-time credentials panel', () => {
  it('shows the credentials once, keeps them out of storage and the URL, and forgets them on close', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Demo Konoba');
    await user.click(screen.getByRole('button', { name: 'Napravi demo restoran' }));

    const dialog = await screen.findByRole('dialog', { name: /Podaci za prijavu/ });
    expect(within(dialog).getByLabelText('Lozinka')).toHaveValue(PASSWORD);
    expect(within(dialog).getByLabelText('Lozinka')).toHaveAttribute('autocomplete', 'off');
    expect(within(dialog).getByLabelText('E-pošta vlasnika')).toHaveAttribute('autocomplete', 'off');
    expect(within(dialog).getByRole('table', { name: 'Zaposleni' })).toHaveTextContent(PIN);
    expect(dialog).toHaveTextContent('Ovo se prikazuje samo jednom');

    const everywhere = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + location.href + document.cookie;
    expect(everywhere).not.toContain(PASSWORD);
    expect(everywhere).not.toContain(PIN);

    await user.click(within(dialog).getByRole('button', { name: 'Zatvori' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    // The password sits in an input value, which textContent never shows: look at the values too.
    expect([...document.querySelectorAll('input')].map((i) => i.value)).not.toContain(PASSWORD);
    expect(document.body.textContent).not.toContain(PASSWORD);
    expect(document.body.textContent).not.toContain(PIN);
  });

  it('sends the typed name and one Idempotency-Key; a double click is one request', async () => {
    const user = userEvent.setup();
    // The server is slow (create is synchronous there): the second click lands while the first request is in flight.
    let release!: () => void;
    onPost = () => new Promise<Response>((resolve) => (release = () => resolve(json(201, credentials()))));
    renderPage();
    await screen.findByText('Demo Konoba');
    await user.type(screen.getByLabelText(/Naziv/), 'Moj demo');
    await user.dblClick(screen.getByRole('button', { name: 'Napravi demo restoran' }));
    expect(posts()).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Napravi demo restoran' })).toBeDisabled();
    expect(screen.getByText('Pravljenje u toku...')).toBeInTheDocument();
    release();
    await screen.findByRole('dialog', { name: /Podaci za prijavu/ });
    expect(posts()).toHaveLength(1);
    expect(JSON.parse(posts()[0]!.body!)).toEqual({ name: 'Moj demo' });
    expect(posts()[0]!.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('after a network failure the retry of the same attempt reuses the same key and nothing is added locally', async () => {
    const user = userEvent.setup();
    let attempt = 0;
    onPost = () => {
      attempt += 1;
      if (attempt === 1) throw new TypeError('Failed to fetch');
      return json(201, credentials());
    };
    renderPage();
    await screen.findByText('Demo Konoba');
    const create = screen.getByRole('button', { name: 'Napravi demo restoran' });
    await user.click(create);
    expect(await screen.findByRole('alert')).toHaveTextContent('Nije uspelo, probajte ponovo');
    expect(screen.getAllByText('Demo Konoba')).toHaveLength(1);
    await user.click(create);
    await screen.findByRole('dialog', { name: /Podaci za prijavu/ });
    expect(posts()).toHaveLength(2);
    expect(posts()[1]!.headers['Idempotency-Key']).toBe(posts()[0]!.headers['Idempotency-Key']);
  });

  it('a replayed answer explains that credentials are not shown again', async () => {
    const user = userEvent.setup();
    onPost = () => json(200, { replayed: true, tenant: tenant() });
    renderPage();
    await screen.findByText('Demo Konoba');
    await user.click(screen.getByRole('button', { name: 'Napravi demo restoran' }));
    expect(await screen.findByText(/ne prikazuju ponovo/)).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('reset', () => {
  it('needs a confirmation, starts focus on Odustani and sends nothing until confirmed', async () => {
    const user = userEvent.setup();
    onPost = () => json(200, credentials({ password: 'nova-lozinka-1' }));
    renderPage();
    await user.click(await screen.findByRole('button', { name: /^Resetuj/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Resetovati demo restoran?' });
    expect(within(dialog).getByRole('button', { name: 'Odustani' })).toHaveFocus();
    expect(dialog).toHaveTextContent('Uparena kasa ostaje upareno.');
    expect(posts()).toHaveLength(0);

    await user.click(within(dialog).getByRole('button', { name: 'Odustani' }));
    expect(posts()).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: /^Resetuj/ }));
    await user.click(within(await screen.findByRole('dialog', { name: 'Resetovati demo restoran?' })).getByRole('button', { name: 'Resetuj' }));
    const panel = await screen.findByRole('dialog', { name: /Novi podaci za prijavu/ });
    expect(within(panel).getByLabelText('Lozinka')).toHaveValue('nova-lozinka-1');
    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.url).toBe(`/api/demo/tenants/${ID}/reset`);
  });

  it('shows the fixed conflict message in an alert on a 409 and re-reads the list', async () => {
    const user = userEvent.setup();
    onPost = () => json(409, { code: 'demo_conflict', message: 'Radnja nije dozvoljena za ovaj restoran.' });
    renderPage();
    await user.click(await screen.findByRole('button', { name: /^Resetuj/ }));
    const before = listReads();
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Resetuj' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Radnja nije dozvoljena za ovaj restoran.');
    await waitFor(() => expect(listReads()).toBeGreaterThan(before));
  });

  it('says the demo no longer exists on a 404 and re-reads the list', async () => {
    const user = userEvent.setup();
    onPost = () => json(404, { code: 'demo_not_found', message: 'Restoran nije pronađen.' });
    renderPage();
    await user.click(await screen.findByRole('button', { name: /^Resetuj/ }));
    const before = listReads();
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Resetuj' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Demo restoran više ne postoji.');
    await waitFor(() => expect(listReads()).toBeGreaterThan(before));
  });
});

describe('delete', () => {
  it('stays disabled until the demo name is typed exactly, then deletes once', async () => {
    const user = userEvent.setup();
    onPost = () => json(200, { deleted: true });
    renderPage();
    await user.click(await screen.findByRole('button', { name: /^Obriši/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Obrisati demo restoran?' });
    expect(dialog).toHaveTextContent('Briše se ceo demo, ne može da se vrati.');
    const confirm = within(dialog).getByRole('button', { name: 'Obriši' });
    expect(confirm).toBeDisabled();

    await user.type(within(dialog).getByLabelText(/Upišite naziv/), 'Demo Kono');
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Upišite naziv/), 'ba');
    expect(confirm).toBeEnabled();

    tenants = [];
    await user.click(confirm);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({ method: 'DELETE', url: `/api/demo/tenants/${ID}` });
    expect(JSON.parse(posts()[0]!.body!)).toEqual({ name: 'Demo Konoba' });
    expect(await screen.findByText('Nema demo restorana')).toBeInTheDocument();
  });
});
