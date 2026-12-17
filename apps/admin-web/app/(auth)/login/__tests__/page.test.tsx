import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';

const replace = vi.fn();
let search = '';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => new URLSearchParams(search),
}));

import LoginPage from '../page';
import { ThemeProvider } from '@/components/ThemeProvider';

// The page carries the theme switch, which needs the provider the root layout supplies in the app.
function renderLogin() {
  return render(
    <ThemeProvider>
      <LoginPage />
    </ThemeProvider>
  );
}

const OK = { expiresAt: 'a', absoluteExpiresAt: 'b' };

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function fillAndSubmit() {
  await userEvent.type(screen.getByLabelText('E-pošta'), 'op@example.com');
  await userEvent.type(screen.getByLabelText('Lozinka'), 'tajna-lozinka');
  await userEvent.type(screen.getByLabelText('Kod iz aplikacije'), '123456');
  await userEvent.click(screen.getByRole('button', { name: 'Prijavi se' }));
}

describe('login page', () => {
  beforeEach(() => {
    replace.mockReset();
    search = '';
    vi.restoreAllMocks();
    window.matchMedia = ((q: string) => ({
      matches: false,
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  });

  it('is a split card with a brand panel, offers the theme switch and has no glass backdrop', () => {
    const { container } = renderLogin();
    expect(container.querySelectorAll('.glass-backdrop')).toHaveLength(0);
    expect(container.querySelector('.login-split .login-brand')).not.toBeNull();
    expect(container.querySelector('.login-card')).toHaveClass('glass');
    expect(container.querySelector('.mesh-bg')).toBeNull();
    expect(screen.getByRole('radiogroup', { name: 'Tema' })).toBeInTheDocument();
  });

  it('signs in and goes to /dashboard', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, OK));
    renderLogin();
    await fillAndSubmit();

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/dashboard'));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/auth/login');
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      email: 'op@example.com',
      password: 'tajna-lozinka',
      totp: '123456',
    });
  });

  it.each([['12345'], ['']])('sends no request for a TOTP of %j and says why', async (code) => {
    // Every login attempt counts against the API's throttle; a code that cannot be right must not spend one.
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, OK));
    renderLogin();
    await userEvent.type(screen.getByLabelText('E-pošta'), 'op@example.com');
    await userEvent.type(screen.getByLabelText('Lozinka'), 'tajna-lozinka');
    if (code) await userEvent.type(screen.getByLabelText('Kod iz aplikacije'), code);
    await userEvent.click(screen.getByRole('button', { name: 'Prijavi se' }));
    expect(await screen.findByText('Unesite šestocifreni kod iz aplikacije.')).toBeInTheDocument();
    expect(screen.getByLabelText('Kod iz aplikacije').getAttribute('aria-invalid')).toBe('true');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns to a same-origin next path', async () => {
    search = 'next=%2Fclients';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, OK));
    renderLogin();
    await fillAndSubmit();
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/clients'));
  });

  it('ignores next=//evil.com', async () => {
    search = 'next=' + encodeURIComponent('//evil.com');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, OK));
    renderLogin();
    await fillAndSubmit();
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/dashboard'));
  });

  it('shows the API message and does not navigate on failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(401, { code: 'invalid_credentials', message: 'Pogrešna e-pošta, lozinka ili kod.' })
    );
    renderLogin();
    await fillAndSubmit();

    expect(await screen.findByRole('alert')).toHaveTextContent('Pogrešna e-pošta, lozinka ili kod.');
    expect(replace).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Prijavi se' })).toBeEnabled();
  });

  it('shows the rate limit message from the API', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(429, { code: 'rate_limited', message: 'Previše pokušaja. Pokušajte kasnije.' })
    );
    renderLogin();
    await fillAndSubmit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Previše pokušaja. Pokušajte kasnije.');
  });

  it('disables the button while the request is in flight and sends one request', async () => {
    let resolve!: (r: Response) => void;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>((r) => (resolve = r)));
    renderLogin();
    await fillAndSubmit();

    const button = screen.getByRole('button', { name: /Prijavljivanje/ });
    expect(button).toBeDisabled();
    await userEvent.click(button);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolve(jsonResponse(200, OK));
    await waitFor(() => expect(replace).toHaveBeenCalled());
  });
});
