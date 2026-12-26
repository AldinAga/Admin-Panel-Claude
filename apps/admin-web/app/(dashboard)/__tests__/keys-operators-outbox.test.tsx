import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useParams: () => ({}),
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

import { formatDateTime } from '@/lib/format';
import KeysPage from '@/app/(dashboard)/keys/page';
import OperatorsPage from '@/app/(dashboard)/operators/page';
import OutboxPage from '@/app/(dashboard)/outbox/page';

const TOTP_LABEL = 'Kod iz aplikacije za autentifikaciju';
const OTPAUTH = 'otpauth://totp/Centralni%20admin:novi%40firma.rs?secret=JBSWY3DPEHPK3PXP&issuer=Centralni%20admin';
const SLOW = { timeout: 3000 };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const key = (keyId: string, status: string, over: Record<string, unknown> = {}) => ({
  keyId,
  status,
  activeFrom: '2026-09-01T08:00:00.000Z',
  activeUntil: null,
  retireAfter: null,
  publicKey: 'PUB',
  ...over,
});
const operator = (over: Record<string, unknown> = {}) => ({
  id: 'op-1',
  email: 'ana@firma.rs',
  displayName: 'Ana Anić',
  status: 'active',
  roles: ['support'],
  createdAt: '2026-09-01T08:00:00.000Z',
  lastLoginAt: '2026-10-10T09:30:00.000Z',
  ...over,
});
const outboxEvent = (seq: number, over: Record<string, unknown> = {}) => ({
  seq,
  kind: 'subscription.changed',
  payload: { subscriptionId: 's-1' },
  attempts: 12,
  lastError: 'Worker nije dostupan',
  lastAttemptAt: '2026-10-11T10:00:00.000Z',
  createdAt: '2026-10-10T10:00:00.000Z',
  ...over,
});

let fetchMock: ReturnType<typeof vi.fn>;
let permissions: string[];
let keysResponse: () => Response;
let rotateResponse: () => Response;
let revokeResponse: () => Response;
let operatorRows: unknown[];
let createResponse: () => Response;
let patchResponse: () => Response;
let outboxRows: unknown[];
let discardResponse: () => Response;

const calls = (method: string, pathname: string) =>
  fetchMock.mock.calls.filter(
    ([u, init]) => new URL(String(u), 'http://x').pathname === pathname && (init?.method ?? 'GET') === method
  );

beforeEach(() => {
  permissions = ['key.rotate', 'operator.manage', 'outbox.manage'];
  keysResponse = () =>
    json({
      keys: [
        key('k-2026-10', 'active'),
        key('k-2026-08', 'retiring', { activeUntil: '2026-10-01T08:00:00.000Z', retireAfter: '2026-11-07T08:00:00.000Z' }),
      ],
      latestKeySetIssuedAt: '2026-10-01T08:00:01.000Z',
    });
  rotateResponse = () => json({ newKeyId: 'k-2026-11' });
  revokeResponse = () => json({ keyId: 'k-2026-08', status: 'retired', alreadyRetired: false });
  operatorRows = [operator(), operator({ id: 'op-2', email: 'vlasnik@firma.rs', displayName: 'Vlada Vlasnik', roles: ['owner'], lastLoginAt: null })];
  createResponse = () =>
    json({ id: 'op-9', email: 'novi@firma.rs', name: 'Novi Operater', status: 'active', roles: ['support'], otpauthUri: OTPAUTH }, 201);
  patchResponse = () => json({ id: 'op-1', email: 'ana@firma.rs', name: 'Ana Anić', status: 'active', roles: ['sales'] });
  outboxRows = [outboxEvent(7), outboxEvent(5, { kind: 'installation.revoked', attempts: 10, lastError: null, lastAttemptAt: null })];
  discardResponse = () => json({ seq: 7, discarded: true });

  fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const u = new URL(url, 'http://x');
    const method = init?.method ?? 'GET';
    const p = u.pathname;
    if (p === '/api/auth/me') {
      return json({ id: 'o', email: 'o@x', name: 'O', roles: [], permissions, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    }
    if (p === '/api/admin/keys' && method === 'GET') return keysResponse();
    if (p === '/api/admin/keys/rotate' && method === 'POST') return rotateResponse();
    if (p === '/api/admin/keys/k-2026-08/revoke' && method === 'POST') return revokeResponse();
    if (p === '/api/admin/operators' && method === 'GET') return json({ items: operatorRows, nextCursor: null });
    if (p === '/api/admin/operators' && method === 'POST') return createResponse();
    if (p === '/api/admin/operators/op-1' && method === 'PATCH') return patchResponse();
    if (p === '/api/admin/outbox' && method === 'GET') return json({ items: outboxRows, nextCursor: null });
    if (p === '/api/admin/outbox/7/discard' && method === 'POST') return discardResponse();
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

/** Types the TOTP code and returns the dialog so a test can submit it once or twice. */
async function totpDialog(name: string) {
  const dialog = await screen.findByRole('dialog', { name });
  fireEvent.change(within(dialog).getByLabelText(TOTP_LABEL), { target: { value: '123456' } });
  return dialog;
}
const submitTwice = (dialog: HTMLElement) => {
  const form = within(dialog).getByRole('button', { name: 'Potvrdi' }).closest('form') as HTMLFormElement;
  act(() => {
    fireEvent.submit(form);
    fireEvent.submit(form);
  });
};

describe('KeysPage', () => {
  it('lists the keys with status, validity and retirement', async () => {
    renderWith(<KeysPage />);
    const table = await screen.findByRole('table', { name: 'Ključevi' }, SLOW);
    const rows = within(table).getAllByRole('row');
    expect(within(rows[1]).getByText('k-2026-10')).toBeInTheDocument();
    expect(within(rows[1]).getByText('Aktivna')).toBeInTheDocument();
    expect(within(rows[2]).getByText('Povlači se')).toBeInTheDocument();
    expect(within(rows[2]).getByText(formatDateTime('2026-11-07T08:00:00.000Z'))).toBeInTheDocument();
  });

  it('explains the consequences, then asks for a fresh TOTP, and rotates once on a double submit', async () => {
    renderWith(<KeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Rotiraj ključ' }, SLOW));

    const confirm = await screen.findByRole('dialog', { name: 'Rotacija ključa' });
    // The text must say what actually happens: new licences use the new key, the old key stays trusted until retirement.
    expect(within(confirm).getByText(/nove licence se potpisuju novim ključem/i)).toBeInTheDocument();
    expect(within(confirm).getByText(/ostaje u skupu pouzdanih ključeva do roka povlačenja/i)).toBeInTheDocument();
    expect(calls('POST', '/api/admin/keys/rotate')).toHaveLength(0);
    fireEvent.click(within(confirm).getByRole('button', { name: 'Nastavi' }));

    const totp = await totpDialog('Potvrda rotacije ključa');
    expect(calls('POST', '/api/admin/keys/rotate')).toHaveLength(0);
    const before = calls('GET', '/api/admin/keys').length;
    submitTwice(totp);

    await waitFor(() => expect(calls('POST', '/api/admin/keys/rotate')).toHaveLength(1));
    expect(calls('POST', '/api/admin/keys/rotate')[0][1].headers['X-TOTP']).toBe('123456');
    expect(await screen.findByText(/k-2026-11/)).toBeInTheDocument();
    await waitFor(() => expect(calls('GET', '/api/admin/keys').length).toBeGreaterThan(before));
    expect(calls('POST', '/api/admin/keys/rotate')).toHaveLength(1);
  });

  it('keeps the code dialog open on a wrong TOTP', async () => {
    rotateResponse = () => json({ code: 'totp_required', message: 'Pogrešan kod.' }, 401);
    renderWith(<KeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Rotiraj ključ' }, SLOW));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Rotacija ključa' })).getByRole('button', { name: 'Nastavi' }));
    const totp = await totpDialog('Potvrda rotacije ključa');
    fireEvent.click(within(totp).getByRole('button', { name: 'Potvrdi' }));
    expect(await within(totp).findByText('Pogrešan kod.')).toBeInTheDocument();
  });

  it('revokes a rotated-out key after a warning and a fresh TOTP: the row turns retired and the button goes away', async () => {
    let revoked = false;
    keysResponse = () =>
      json({
        keys: [
          key('k-2026-10', 'active'),
          revoked
            ? key('k-2026-08', 'retired', { retireAfter: '2026-12-01T08:00:00.000Z' })
            : key('k-2026-08', 'retiring', { activeUntil: '2026-10-01T08:00:00.000Z', retireAfter: '2026-11-07T08:00:00.000Z' }),
        ],
        latestKeySetIssuedAt: '2026-10-01T08:00:01.000Z',
      });
    revokeResponse = () => {
      revoked = true;
      return json({ keyId: 'k-2026-08', status: 'retired', alreadyRetired: false });
    };
    renderWith(<KeysPage />);
    const table = await screen.findByRole('table', { name: 'Ključevi' }, SLOW);
    // Only the rotated-out key has the button; the active one never does.
    expect(within(table).getAllByRole('button', { name: /^Opozovi ključ/ })).toHaveLength(1);
    fireEvent.click(within(table).getByRole('button', { name: 'Opozovi ključ k-2026-08' }));

    const confirm = await screen.findByRole('dialog', { name: 'Opoziv ključa' });
    expect(within(confirm).getByText(/ne može poništiti/i)).toBeInTheDocument();
    // Mutant: dropping the "possibly leaked" scoping or restoring the false single-pin claim fails these.
    expect(within(confirm).getByText(/možda procureo/i)).toBeInTheDocument();
    expect(within(confirm).getByText(/Red događaja/)).toBeInTheDocument();
    expect(confirm.textContent).not.toMatch(/neće moći da proveri nove licence|pinove/i);
    expect(calls('POST', '/api/admin/keys/k-2026-08/revoke')).toHaveLength(0);
    fireEvent.click(within(confirm).getByRole('button', { name: 'Nastavi' }));

    const totp = await totpDialog('Potvrda opoziva ključa');
    expect(calls('POST', '/api/admin/keys/k-2026-08/revoke')).toHaveLength(0);
    submitTwice(totp);

    await waitFor(() => expect(calls('POST', '/api/admin/keys/k-2026-08/revoke')).toHaveLength(1));
    expect(calls('POST', '/api/admin/keys/k-2026-08/revoke')[0][1].headers['X-TOTP']).toBe('123456');
    expect(await screen.findByText(/Ključ k-2026-08 je opozvan/)).toBeInTheDocument();
    // Mutant: forgetting setRevokeTarget(null) after success leaves the dialog open.
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(within(screen.getByRole('table', { name: 'Ključevi' })).getAllByRole('row')[2]).toHaveTextContent('Povučen'));
    expect(screen.queryByRole('button', { name: /^Opozovi ključ/ })).toBeNull();
    expect(calls('POST', '/api/admin/keys/k-2026-08/revoke')).toHaveLength(1);
  });

  it('keeps the revoke code dialog open on a wrong TOTP and sends nothing else', async () => {
    revokeResponse = () => json({ code: 'totp_required', message: 'Pogrešan kod.' }, 401);
    renderWith(<KeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Opozovi ključ k-2026-08' }, SLOW));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Opoziv ključa' })).getByRole('button', { name: 'Nastavi' }));
    const totp = await totpDialog('Potvrda opoziva ključa');
    fireEvent.click(within(totp).getByRole('button', { name: 'Potvrdi' }));
    expect(await within(totp).findByText('Pogrešan kod.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Opozovi ključ k-2026-08' })).toBeInTheDocument();
  });

  it('shows another revoke error as the API worded it and closes the dialog', async () => {
    revokeResponse = () => json({ code: 'key_is_current', message: 'Ovo je trenutni ključ za potpisivanje.' }, 409);
    renderWith(<KeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Opozovi ključ k-2026-08' }, SLOW));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Opoziv ključa' })).getByRole('button', { name: 'Nastavi' }));
    const totp = await totpDialog('Potvrda opoziva ključa');
    fireEvent.click(within(totp).getByRole('button', { name: 'Potvrdi' }));
    expect(await screen.findByText('Ovo je trenutni ključ za potpisivanje.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('refetches the key list after a revoke error', async () => {
    revokeResponse = () => json({ code: 'key_is_current', message: 'Ovo je trenutni ključ za potpisivanje.' }, 409);
    renderWith(<KeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Opozovi ključ k-2026-08' }, SLOW));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Opoziv ključa' })).getByRole('button', { name: 'Nastavi' }));
    const totp = await totpDialog('Potvrda opoziva ključa');
    const before = calls('GET', '/api/admin/keys').length;
    fireEvent.click(within(totp).getByRole('button', { name: 'Potvrdi' }));
    await screen.findByText('Ovo je trenutni ključ za potpisivanje.');
    // Mutant: removing `await actions.refresh()` from the error branch leaves the list stale.
    await waitFor(() => expect(calls('GET', '/api/admin/keys').length).toBeGreaterThan(before));
  });

  it('does not claim a revoke happened when the key was already retired', async () => {
    revokeResponse = () => json({ keyId: 'k-2026-08', status: 'retired', alreadyRetired: true });
    renderWith(<KeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Opozovi ključ k-2026-08' }, SLOW));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Opoziv ključa' })).getByRole('button', { name: 'Nastavi' }));
    const totp = await totpDialog('Potvrda opoziva ključa');
    const before = calls('GET', '/api/admin/keys').length;
    fireEvent.click(within(totp).getByRole('button', { name: 'Potvrdi' }));
    // Mutant: ignoring alreadyRetired prints "je opozvan" for a call that wrote nothing.
    expect(await screen.findByText(/već bio povučen/)).toBeInTheDocument();
    expect(screen.queryByText(/je opozvan/)).toBeNull();
    await waitFor(() => expect(calls('GET', '/api/admin/keys').length).toBeGreaterThan(before));
  });

  it('says "Nemate dozvolu" instead of the raw message when the API answers 403', async () => {
    keysResponse = () => json({ code: 'forbidden', message: 'Zabranjeno.' }, 403);
    renderWith(<KeysPage />);
    expect(await screen.findByText('Nemate dozvolu', {}, SLOW)).toBeInTheDocument();
    expect(screen.queryByText('Zabranjeno.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Rotiraj ključ' })).toBeNull();
  });

  it.each([
    [['key.rotate'], true],
    [[], false],
  ])('with permissions %j, once me has loaded, "Rotiraj ključ" is shown: %s', async (granted, shown) => {
    permissions = granted;
    const { qc } = renderWith(<KeysPage />);
    await screen.findByRole('table', { name: 'Ključevi' }, SLOW);
    await waitFor(() => expect(qc.getQueryData(['me'])).toBeDefined());
    expect(screen.queryByRole('button', { name: 'Rotiraj ključ' }) !== null).toBe(shown);
    expect(screen.queryByRole('button', { name: /^Opozovi ključ/ }) !== null).toBe(shown);
  });

  it('shows other errors as received', async () => {
    keysResponse = () => json({ code: 'boom', message: 'Baza nije dostupna.' }, 500);
    renderWith(<KeysPage />);
    expect(await screen.findByText('Baza nije dostupna.', {}, SLOW)).toBeInTheDocument();
    expect(screen.queryByText('Nemate dozvolu')).toBeNull();
  });
});

describe('OperatorsPage', () => {
  it('lists operators with Serbian role labels and status', async () => {
    renderWith(<OperatorsPage />);
    const table = await screen.findByRole('table', { name: 'Operateri' }, SLOW);
    expect(within(table).getByText('ana@firma.rs')).toBeInTheDocument();
    expect(within(table).getByText('Podrška')).toBeInTheDocument();
    expect(within(table).getByText('Vlasnik')).toBeInTheDocument();
    expect(within(table).getAllByText('Aktivan')).toHaveLength(2);
  });

  it('says "Nemate dozvolu" on 403', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      new URL(url, 'http://x').pathname === '/api/auth/me'
        ? json({ id: 'o', email: 'o@x', name: 'O', roles: [], permissions: [], expiresAt: new Date(Date.now() + 3_600_000).toISOString() })
        : json({ code: 'forbidden', message: 'Zabranjeno.' }, 403)
    );
    renderWith(<OperatorsPage />);
    expect(await screen.findByText('Nemate dozvolu', {}, SLOW)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Novi operater' })).toBeNull();
  });

  it.each([
    [['operator.manage'], true],
    [[], false],
  ])('with permissions %j, once me has loaded, "Novi operater" and "Izmeni" are shown: %s', async (granted, shown) => {
    permissions = granted;
    const { qc } = renderWith(<OperatorsPage />);
    await screen.findByRole('table', { name: 'Operateri' }, SLOW);
    await waitFor(() => expect(qc.getQueryData(['me'])).toBeDefined());
    expect(screen.queryByRole('button', { name: 'Novi operater' }) !== null).toBe(shown);
    expect(screen.queryByRole('button', { name: 'Izmeni ana@firma.rs' }) !== null).toBe(shown);
  });

  it('does not promise a password change the panel cannot do', async () => {
    renderWith(<OperatorsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Novi operater' }, SLOW));
    const dialog = await screen.findByRole('dialog', { name: 'Novi operater' });
    // There is no password-change endpoint or screen: no "temporary", no "changes it after the first login".
    expect(within(dialog).queryByLabelText(/Privremena/)).toBeNull();
    expect(dialog.textContent).not.toMatch(/menja posle prve prijave/);
    expect(within(dialog).getByText(/promena lozinke u panelu još ne postoji/i)).toBeInTheDocument();
  });

  it('shows the otpauth address even when the operators refetch after creating never settles', async () => {
    // A 401 during that refetch unloads the page; the address must already be on screen by then.
    const base = fetchMock.getMockImplementation()!;
    let created = false;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const p = new URL(url, 'http://x').pathname;
      const method = init?.method ?? 'GET';
      if (created && p === '/api/admin/operators' && method === 'GET') return new Promise<Response>(() => {});
      if (p === '/api/admin/operators' && method === 'POST') created = true;
      return base(url, init);
    });
    const { dialog } = await fillNew();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Nastavi' }));
    fireEvent.click(within(await totpDialog('Potvrda izmene operatera')).getByRole('button', { name: 'Potvrdi' }));
    const secret = await screen.findByRole('dialog', { name: 'Podešavanje aplikacije za autentifikaciju' }, SLOW);
    expect(within(secret).getByText(OTPAUTH)).toBeInTheDocument();
  });

  it('re-reads me after an operator edit, so editing yourself refreshes what the UI offers', async () => {
    const dialog = await startEdit();
    fireEvent.change(within(dialog).getByLabelText('Status'), { target: { value: 'disabled' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Nastavi' }));
    const before = calls('GET', '/api/auth/me').length;
    fireEvent.click(within(await totpDialog('Potvrda izmene operatera')).getByRole('button', { name: 'Potvrdi' }));
    await waitFor(() => expect(calls('PATCH', '/api/admin/operators/op-1')).toHaveLength(1));
    await waitFor(() => expect(calls('GET', '/api/auth/me').length).toBeGreaterThan(before));
  });

  async function fillNew(over: { email?: string; name?: string; password?: string; role?: string } = {}) {
    const view = renderWith(<OperatorsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Novi operater' }, SLOW));
    const dialog = await screen.findByRole('dialog', { name: 'Novi operater' });
    fireEvent.change(within(dialog).getByLabelText('E-pošta'), { target: { value: over.email ?? 'novi@firma.rs' } });
    fireEvent.change(within(dialog).getByLabelText('Ime'), { target: { value: over.name ?? 'Novi Operater' } });
    fireEvent.change(within(dialog).getByLabelText('Lozinka'), { target: { value: over.password ?? 'privremena-lozinka-1' } });
    fireEvent.click(within(dialog).getByLabelText(over.role ?? 'Podrška'));
    return { ...view, dialog };
  }

  it('validates the form before asking for a code', async () => {
    const { dialog } = await fillNew({ password: 'kratka' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Nastavi' }));
    expect(await within(dialog).findByText('Lozinka mora imati najmanje 12 znakova.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Potvrda izmene operatera' })).toBeNull();
    expect(calls('POST', '/api/admin/operators')).toHaveLength(0);
  });

  it('creates the operator behind a fresh TOTP and shows the QR and address once, leaving no trace in any cache', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    const { qc, dialog } = await fillNew();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Nastavi' }));
    const totp = await totpDialog('Potvrda izmene operatera');
    expect(calls('POST', '/api/admin/operators')).toHaveLength(0);
    fireEvent.click(within(totp).getByRole('button', { name: 'Potvrdi' }));

    const secret = await screen.findByRole('dialog', { name: 'Podešavanje aplikacije za autentifikaciju' }, SLOW);
    const post = calls('POST', '/api/admin/operators')[0];
    expect(post[1].headers['X-TOTP']).toBe('123456');
    expect(JSON.parse(String(post[1].body))).toEqual({
      email: 'novi@firma.rs',
      name: 'Novi Operater',
      password: 'privremena-lozinka-1',
      roles: ['support'],
    });
    expect(within(secret).getByText(OTPAUTH)).toBeInTheDocument();
    const qr = await within(secret).findByRole('img', { name: 'QR kod' }, SLOW);
    expect(qr.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    expect(within(secret).getByText(/samo jednom/i)).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(within(secret).getByRole('button', { name: 'Kopiraj' }));
    });
    expect(writeText).toHaveBeenCalledWith(OTPAUTH);

    fireEvent.click(within(secret).getByRole('button', { name: 'Zatvori' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.body.textContent).not.toContain('JBSWY3DPEHPK3PXP');
    expect(document.querySelector('img')).toBeNull();

    // A refetch after closing must not bring it back, and neither cache may hold it.
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['operators'] });
    });
    expect(document.body.textContent).not.toContain('JBSWY3DPEHPK3PXP');
    expect(JSON.stringify(qc.getQueryCache().getAll().map((q) => q.state.data))).not.toContain('JBSWY3DPEHPK3PXP');
    expect(JSON.stringify(qc.getMutationCache().getAll().map((m) => m.state.data))).not.toContain('JBSWY3DPEHPK3PXP');
  });

  it('creates one operator when the code is submitted twice', async () => {
    const { dialog } = await fillNew();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Nastavi' }));
    submitTwice(await totpDialog('Potvrda izmene operatera'));
    await screen.findByRole('dialog', { name: 'Podešavanje aplikacije za autentifikaciju' }, SLOW);
    expect(calls('POST', '/api/admin/operators')).toHaveLength(1);
  });

  it('returns to the form with the API message when the e-mail is taken, instead of asking for another code', async () => {
    createResponse = () => json({ code: 'email_taken', message: 'Operater sa ovom email adresom već postoji.' }, 409);
    const { dialog } = await fillNew();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Nastavi' }));
    fireEvent.click(within(await totpDialog('Potvrda izmene operatera')).getByRole('button', { name: 'Potvrdi' }));

    expect(await screen.findByText('Operater sa ovom email adresom već postoji.', {}, SLOW)).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Potvrda izmene operatera' })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Novi operater' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Podešavanje aplikacije za autentifikaciju' })).toBeNull();
  });

  async function startEdit() {
    renderWith(<OperatorsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Izmeni ana@firma.rs' }, SLOW));
    return screen.findByRole('dialog', { name: 'Izmena operatera' });
  }

  it('changes roles and status behind a fresh TOTP, sending only what changed', async () => {
    const dialog = await startEdit();
    fireEvent.click(within(dialog).getByLabelText('Podrška'));
    fireEvent.click(within(dialog).getByLabelText('Prodaja'));
    fireEvent.change(within(dialog).getByLabelText('Status'), { target: { value: 'disabled' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Nastavi' }));
    const totp = await totpDialog('Potvrda izmene operatera');
    const before = calls('GET', '/api/admin/operators').length;
    submitTwice(totp);

    await waitFor(() => expect(calls('PATCH', '/api/admin/operators/op-1')).toHaveLength(1));
    const patch = calls('PATCH', '/api/admin/operators/op-1')[0];
    expect(patch[1].headers['X-TOTP']).toBe('123456');
    expect(JSON.parse(String(patch[1].body))).toEqual({ roles: ['sales'], status: 'disabled' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(calls('GET', '/api/admin/operators').length).toBeGreaterThan(before));
    expect(calls('PATCH', '/api/admin/operators/op-1')).toHaveLength(1);
  });

  it('shows the last_owner refusal in the form', async () => {
    patchResponse = () => json({ code: 'last_owner', message: 'Ne možete ukloniti poslednjeg aktivnog vlasnika.' }, 409);
    const dialog = await startEdit();
    fireEvent.change(within(dialog).getByLabelText('Status'), { target: { value: 'disabled' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Nastavi' }));
    fireEvent.click(within(await totpDialog('Potvrda izmene operatera')).getByRole('button', { name: 'Potvrdi' }));

    expect(await screen.findByText('Ne možete ukloniti poslednjeg aktivnog vlasnika.', {}, SLOW)).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Izmena operatera' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Potvrda izmene operatera' })).toBeNull();
  });

  it('refuses an edit that changes nothing without asking for a code', async () => {
    const dialog = await startEdit();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Nastavi' }));
    expect(await within(dialog).findByText('Nema izmena za čuvanje.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Potvrda izmene operatera' })).toBeNull();
  });
});

describe('OutboxPage', () => {
  it('lists stuck events by default and all pending ones when the filter is cleared', async () => {
    renderWith(<OutboxPage />);
    const table = await screen.findByRole('table', { name: 'Red događaja' }, SLOW);
    const rows = within(table).getAllByRole('row');
    expect(within(rows[1]).getByText('subscription.changed')).toBeInTheDocument();
    expect(within(rows[1]).getByText('12')).toBeInTheDocument();
    expect(within(rows[1]).getByText('Worker nije dostupan')).toBeInTheDocument();
    expect(calls('GET', '/api/admin/outbox')[0][0]).toContain('stuck=true');

    fireEvent.click(screen.getByLabelText('Samo zaglavljeni'));
    await waitFor(() => expect(calls('GET', '/api/admin/outbox').some(([u]) => String(u).includes('stuck=false'))).toBe(true));
  });

  async function startDiscard() {
    renderWith(<OutboxPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Odbaci događaj 7' }, SLOW));
    const reasonDialog = await screen.findByRole('dialog', { name: 'Odbacivanje događaja' });
    fireEvent.change(within(reasonDialog).getByLabelText('Razlog odbacivanja'), { target: { value: 'Pretplata je ponovo sačuvana' } });
    fireEvent.click(within(reasonDialog).getByRole('button', { name: 'Nastavi' }));
    return totpDialog('Potvrda odbacivanja događaja');
  }

  it('sends the reason and X-TOTP, once, and re-reads the queue', async () => {
    const totp = await startDiscard();
    expect(calls('POST', '/api/admin/outbox/7/discard')).toHaveLength(0);
    const before = calls('GET', '/api/admin/outbox').length;
    submitTwice(totp);

    await waitFor(() => expect(calls('POST', '/api/admin/outbox/7/discard')).toHaveLength(1));
    const post = calls('POST', '/api/admin/outbox/7/discard')[0];
    expect(post[1].headers['X-TOTP']).toBe('123456');
    expect(JSON.parse(String(post[1].body))).toEqual({ reason: 'Pretplata je ponovo sačuvana' });
    await waitFor(() => expect(calls('GET', '/api/admin/outbox').length).toBeGreaterThan(before));
    expect(calls('POST', '/api/admin/outbox/7/discard')).toHaveLength(1);
  });

  it('shows outbox_event_not_pending as its message and closes the dialogs', async () => {
    discardResponse = () => json({ code: 'outbox_event_not_pending', message: 'Događaj je već obrađen.' }, 409);
    const totp = await startDiscard();
    fireEvent.click(within(totp).getByRole('button', { name: 'Potvrdi' }));
    expect(await screen.findByText('Događaj je već obrađen.', {}, SLOW)).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('requires a reason before asking for the code', async () => {
    renderWith(<OutboxPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Odbaci događaj 7' }, SLOW));
    const reasonDialog = await screen.findByRole('dialog', { name: 'Odbacivanje događaja' });
    fireEvent.click(within(reasonDialog).getByRole('button', { name: 'Nastavi' }));
    expect(await within(reasonDialog).findByText('Razlog je obavezan.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Potvrda odbacivanja događaja' })).toBeNull();
  });

  // Gating is only meaningful once /api/auth/me has answered: before that can() is false for everyone,
  // so a "hidden" assertion made earlier would pass whatever the permissions were.
  it.each([
    [['outbox.manage'], true],
    [[], false],
  ])('with permissions %j, once me has loaded, the discard action is shown: %s', async (granted, shown) => {
    permissions = granted;
    const { qc } = renderWith(<OutboxPage />);
    await screen.findByRole('table', { name: 'Red događaja' }, SLOW);
    await waitFor(() => expect(qc.getQueryData(['me'])).toBeDefined());
    expect(screen.queryByRole('button', { name: 'Odbaci događaj 7' }) !== null).toBe(shown);
  });

  describe('test alarm button', () => {
    const TEST_LABEL = 'Pošalji probni alarm';
    const withAlertTest = (respond: () => Response) => {
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((url: string, init?: RequestInit) =>
        new URL(url, 'http://x').pathname === '/api/admin/alerts/test' && init?.method === 'POST' ? Promise.resolve(respond()) : base(url, init)
      );
    };
    const clickSend = async () => {
      renderWith(<OutboxPage />);
      fireEvent.click(await screen.findByRole('button', { name: TEST_LABEL }, SLOW));
    };

    it('posts once without a TOTP and shows the API message as a success', async () => {
      withAlertTest(() => json({ sent: true, provider: 'telegram', message: 'Probni alarm je poslat. Proverite Telegram.' }));
      await clickSend();
      const msg = await screen.findByText('Probni alarm je poslat. Proverite Telegram.', {}, SLOW);
      expect(msg).toHaveClass('notice-ok');
      const posts = calls('POST', '/api/admin/alerts/test');
      expect(posts).toHaveLength(1);
      expect(posts[0][1].headers['X-TOTP']).toBeUndefined();
      expect(posts[0][1].headers['X-Admin-Web']).toBe('1');
    });

    it('shows sent:false (noop provider) as a warning, not as success', async () => {
      withAlertTest(() => json({ sent: false, provider: 'noop', message: 'Probni alarm NIJE poslat.' }));
      await clickSend();
      const msg = await screen.findByText('Probni alarm NIJE poslat.', {}, SLOW);
      expect(msg).toHaveClass('notice-warn');
      expect(msg).not.toHaveClass('notice-ok');
    });

    it('explains the rate limit on 429', async () => {
      withAlertTest(() => json({ code: 'rate_limited', message: 'x' }, 429));
      await clickSend();
      const msg = await screen.findByText(/najviše jednom u minutu/, {}, SLOW);
      expect(msg).toHaveClass('notice-warn');
    });

    it('is hidden without outbox.manage once me has loaded', async () => {
      permissions = [];
      const { qc } = renderWith(<OutboxPage />);
      await screen.findByRole('table', { name: 'Red događaja' }, SLOW);
      await waitFor(() => expect(qc.getQueryData(['me'])).toBeDefined());
      expect(screen.queryByRole('button', { name: TEST_LABEL })).toBeNull();
    });
  });

  it('says "Nemate dozvolu" when the API refuses the list', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      new URL(url, 'http://x').pathname === '/api/auth/me'
        ? json({ id: 'o', email: 'o@x', name: 'O', roles: [], permissions: [], expiresAt: new Date(Date.now() + 3_600_000).toISOString() })
        : json({ code: 'forbidden', message: 'Zabranjeno.' }, 403)
    );
    renderWith(<OutboxPage />);
    expect(await screen.findByText('Nemate dozvolu', {}, SLOW)).toBeInTheDocument();
  });
});
