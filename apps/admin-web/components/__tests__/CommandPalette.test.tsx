import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import AppShell from '@/components/AppShell';
import CommandPalette, { PALETTE_DEBOUNCE_MS } from '@/components/CommandPalette';
import { ThemeProvider } from '@/components/ThemeProvider';

const push = vi.fn();
vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard', useRouter: () => ({ push }) }));

const OWNER = [
  'client.read',
  'client.write',
  'subscription.write',
  'installation.read',
  'installation.create',
  'invoice.write',
  'key.rotate',
  'operator.manage',
  'outbox.manage',
];

const client = (id: string, name: string) => ({
  id,
  createdAt: '2026-01-01T00:00:00.000Z',
  name,
  legalName: null,
  pib: null,
  registrationNumber: null,
  address: null,
  contactEmail: null,
  sefId: null,
  status: 'active',
  notes: null,
});
const installation = (id: string, clientId: string, clientName: string, name: string) => ({
  id,
  subscriptionId: 's1',
  clientId,
  clientName,
  productKey: 'pos',
  kind: 'on_prem',
  name,
  status: 'active',
  version: null,
  releaseChannel: null,
  lastHeartbeatAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  latestRevision: null,
  latestValidUntil: null,
});

type Handler = (url: URL) => Response | Promise<Response>;
let permissions: string[];
let handler: Handler;
const calls: string[] = [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function stubFetch() {
  calls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const url = new URL(input, 'http://localhost');
      if (url.pathname === '/api/auth/me') {
        return json({
          id: 'o',
          email: 'o@x',
          name: 'Ana Petrović',
          roles: ['owner'],
          permissions,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      calls.push(url.pathname.replace('/api/admin/', '') + url.search);
      return handler(url);
    })
  );
}

/** The two search endpoints, answered from small fixtures. */
function fleet(): Handler {
  return (url) => {
    if (url.pathname.endsWith('/clients')) {
      const q = (url.searchParams.get('q') ?? '').toLowerCase();
      const all = [client('c1', 'Picerija Dorćol'), client('c2', 'Kafe Luna')];
      return json({ items: all.filter((c) => c.name.toLowerCase().includes(q)), nextCursor: null });
    }
    if (url.pathname.endsWith('/installations')) {
      const id = url.searchParams.get('clientId');
      return json({
        items: id === 'c1' ? [installation('i1', 'c1', 'Picerija Dorćol', 'Kasa 1')] : [],
        nextCursor: null,
      });
    }
    return json({}, 404);
  };
}

beforeEach(() => {
  push.mockReset();
  permissions = OWNER;
  handler = fleet();
  window.matchMedia = ((q: string) => ({
    matches: false,
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  stubFetch();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function withProviders(children: React.ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>{children}</ThemeProvider>
    </QueryClientProvider>
  );
}
function renderPalette(onClose = vi.fn()) {
  render(withProviders(<CommandPalette onClose={onClose} />));
  return onClose;
}
function renderShell(extra?: React.ReactNode) {
  return render(
    withProviders(
      <AppShell>
        <p>sadržaj stranice</p>
        {extra}
      </AppShell>
    )
  );
}
const palette = () => screen.getByRole('dialog', { name: 'Komandna paleta' });
const input = () => screen.getByRole('combobox');
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const searchCalls = () => calls.filter((c) => c.startsWith('clients?q=') || c.startsWith('installations'));
/** The page and action entries only show once `me` has arrived. */
const ready = () => screen.findByRole('option', { name: /Kontrolna tabla/ });

describe('opening and closing', () => {
  it('opens on Ctrl K and on Cmd K, and Escape closes it', async () => {
    renderShell();
    expect(screen.queryByRole('dialog', { name: 'Komandna paleta' })).not.toBeInTheDocument();
    await userEvent.keyboard('{Control>}k{/Control}');
    expect(palette()).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Komandna paleta' })).not.toBeInTheDocument();
    await userEvent.keyboard('{Meta>}k{/Meta}');
    expect(palette()).toBeInTheDocument();
  });

  it('opens from the top bar search pill, which is a live control now', async () => {
    renderShell();
    const pill = screen.getByRole('button', { name: /pretraga/i });
    expect(pill).toHaveTextContent('Ctrl K');
    expect(pill).not.toHaveAttribute('aria-disabled');
    await userEvent.click(pill);
    expect(palette()).toBeInTheDocument();
    expect(input()).toHaveFocus();
  });

  it('puts focus in the search box and hands it back to where it came from on Escape', async () => {
    renderShell();
    const menu = screen.getByRole('button', { name: 'Meni' });
    menu.focus();
    await userEvent.keyboard('{Control>}k{/Control}');
    expect(input()).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(menu).toHaveFocus();
  });

  it('Ctrl K opens it even from a text field, but typing in a field never does', async () => {
    renderShell(<input aria-label="polje" />);
    await userEvent.click(screen.getByLabelText('polje'));
    await userEvent.keyboard('kK/ pretraga');
    expect(screen.queryByRole('dialog', { name: 'Komandna paleta' })).not.toBeInTheDocument();
    await userEvent.keyboard('{Control>}k{/Control}');
    expect(palette()).toBeInTheDocument();
  });

  it('Ctrl K again closes it', async () => {
    renderShell();
    await userEvent.keyboard('{Control>}k{/Control}');
    await userEvent.keyboard('{Control>}k{/Control}');
    expect(screen.queryByRole('dialog', { name: 'Komandna paleta' })).not.toBeInTheDocument();
  });

  it('does not open on top of another dialog, whose unsaved input it would bury', async () => {
    renderShell(
      <div role="dialog" aria-modal="true" aria-label="Potvrda">
        <input aria-label="kod" />
      </div>
    );
    await userEvent.click(screen.getByLabelText('kod'));
    await userEvent.keyboard('{Control>}k{/Control}');
    expect(screen.queryByRole('dialog', { name: 'Komandna paleta' })).not.toBeInTheDocument();
  });

  it('closes on a click on the backdrop and from the close button, not from a click inside', async () => {
    const onClose = renderPalette();
    await userEvent.click(palette());
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Zatvori' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByTestId('palette-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('keeps Tab inside the dialog', async () => {
    renderPalette();
    expect(input()).toHaveFocus();
    await userEvent.tab();
    expect(palette()).toContainElement(document.activeElement as HTMLElement);
    await userEvent.tab();
    await userEvent.tab();
    expect(palette()).toContainElement(document.activeElement as HTMLElement);
    await userEvent.tab({ shift: true });
    expect(palette()).toContainElement(document.activeElement as HTMLElement);
  });
});

describe('combobox semantics and keyboard navigation', () => {
  it('is a combobox over a listbox, with the selected option announced through aria-activedescendant', async () => {
    renderPalette();
    await ready();
    const box = input();
    const list = screen.getByRole('listbox');
    expect(box).toHaveAttribute('aria-controls', list.id);
    expect(box).toHaveAttribute('aria-expanded', 'true');
    expect(box).toHaveAttribute('aria-autocomplete', 'list');
    const options = within(list).getAllByRole('option');
    expect(options.length).toBeGreaterThan(3);
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    expect(box).toHaveAttribute('aria-activedescendant', options[0]!.id);
    await userEvent.keyboard('{ArrowDown}');
    expect(options[1]).toHaveAttribute('aria-selected', 'true');
    expect(options[0]).toHaveAttribute('aria-selected', 'false');
    expect(box).toHaveAttribute('aria-activedescendant', options[1]!.id);
    // Focus never leaves the text box: the options are announced, not focused.
    expect(box).toHaveFocus();
  });

  it('wraps around at both ends', async () => {
    renderPalette();
    await ready();
    const options = screen.getAllByRole('option');
    await userEvent.keyboard('{ArrowUp}');
    expect(options[options.length - 1]).toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{ArrowDown}');
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
  });

  it('Enter goes to the selected entry and closes the palette', async () => {
    const onClose = renderPalette();
    await ready();
    await userEvent.keyboard('{ArrowDown}{Enter}');
    const second = screen.getAllByRole('option')[1]!;
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith(second.getAttribute('data-href'));
    expect(onClose).toHaveBeenCalled();
  });

  it('a mouse click goes to the entry, and hovering moves the selection', async () => {
    const onClose = renderPalette();
    await ready();
    const target = screen.getByRole('option', { name: /Proizvodi/ });
    await userEvent.hover(target);
    expect(target).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(target);
    expect(push).toHaveBeenCalledWith('/products');
    expect(onClose).toHaveBeenCalled();
  });

  it('Enter with nothing to select does nothing', async () => {
    permissions = [];
    renderPalette();
    await userEvent.type(input(), 'zzz{Enter}');
    expect(push).not.toHaveBeenCalled();
  });
});

describe('search requests', () => {
  it('sends nothing for fewer than two characters', async () => {
    renderPalette();
    await ready();
    await userEvent.type(input(), 'p');
    await wait(PALETTE_DEBOUNCE_MS + 150);
    expect(searchCalls()).toEqual([]);
  });

  it('waits out the debounce, then asks once for the whole term', async () => {
    renderPalette();
    await ready();
    await userEvent.type(input(), 'pic');
    expect(searchCalls()).toEqual([]);
    await wait(PALETTE_DEBOUNCE_MS - 120);
    expect(searchCalls()).toEqual([]);
    await screen.findByRole('option', { name: 'Picerija Dorćol' });
    expect(calls.filter((c) => c.startsWith('clients?q='))).toEqual(['clients?q=pic&limit=5']);
  });

  it('finds clients and the installations of the clients it found, linking to their pages', async () => {
    renderPalette();
    await ready();
    await userEvent.type(input(), 'pic');
    const clientOption = await screen.findByRole('option', { name: 'Picerija Dorćol' });
    expect(clientOption).toHaveAttribute('data-href', '/clients/c1');
    const inst = await screen.findByRole('option', { name: /Kasa 1/ });
    expect(inst).toHaveAttribute('data-href', '/installations/i1');
    expect(inst).toHaveTextContent('Picerija Dorćol');
    await userEvent.keyboard('{Enter}');
    expect(push).toHaveBeenCalledWith('/clients/c1');
  });

  it('percent-encodes what the operator typed', async () => {
    renderPalette();
    await ready();
    await userEvent.type(input(), 'a&b=%');
    await wait(PALETTE_DEBOUNCE_MS + 100);
    await waitFor(() => expect(calls.some((c) => c.startsWith('clients?q='))).toBe(true));
    expect(calls.find((c) => c.startsWith('clients?q='))).toBe('clients?q=a%26b%3D%25&limit=5');
  });

  it('never lets a slow, older answer replace the newer one', async () => {
    const resolvers: Record<string, (r: Response) => void> = {};
    handler = (url) => {
      if (url.pathname.endsWith('/clients')) {
        return new Promise<Response>((res) => {
          resolvers[url.searchParams.get('q')!] = res;
        });
      }
      return json({ items: [], nextCursor: null });
    };
    renderPalette();
    await ready();
    await userEvent.type(input(), 'ab');
    await waitFor(() => expect(resolvers['ab']).toBeDefined());
    await userEvent.type(input(), 'c');
    await waitFor(() => expect(resolvers['abc']).toBeDefined());
    await act(async () => resolvers['abc']!(json({ items: [client('c9', 'Novi odgovor')], nextCursor: null })));
    await screen.findByRole('option', { name: /Novi odgovor/ });
    await act(async () => resolvers['ab']!(json({ items: [client('c8', 'Stari odgovor')], nextCursor: null })));
    await wait(50);
    expect(screen.getByRole('option', { name: /Novi odgovor/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Stari odgovor/ })).not.toBeInTheDocument();
  });

  it('says "Nema rezultata" when nothing matches, instead of an empty box', async () => {
    renderPalette();
    await ready();
    await userEvent.type(input(), 'qqqq');
    expect(await screen.findByText('Nema rezultata')).toBeInTheDocument();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(input()).toHaveAttribute('aria-expanded', 'false');
  });

  it('ignores Enter while a search is pending, in the debounce window and while the request is in flight', async () => {
    let release: (r: Response) => void = () => {};
    handler = (url) =>
      url.pathname.endsWith('/clients') ? new Promise<Response>((res) => (release = res)) : json({ items: [], nextCursor: null });
    renderPalette();
    await ready();
    // "ab" already matches a page shortcut ("Kontrolna tabla"), which Enter must not open on the operator's behalf.
    await userEvent.type(input(), 'ab{Enter}');
    expect(push).not.toHaveBeenCalled();
    await waitFor(() => expect(calls.some((c) => c.startsWith('clients?q=ab'))).toBe(true));
    await userEvent.keyboard('{Enter}');
    expect(push).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Pretraga…');
    await act(async () => release(json({ items: [client('c9', 'Abaka')], nextCursor: null })));
    await screen.findByRole('option', { name: 'Abaka' });
    await userEvent.keyboard('{Enter}');
    expect(push).toHaveBeenCalledWith('/clients/c9');
  });

  it('keeps the clients and says so when only the installations could not be loaded', async () => {
    handler = (url) => (url.pathname.endsWith('/installations') ? json({ code: 'boom', message: 'x' }, 500) : fleet()(url));
    renderPalette();
    await ready();
    await userEvent.type(input(), 'pic');
    expect(await screen.findByRole('option', { name: 'Picerija Dorćol' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Instalacije trenutno nisu dostupne'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Kasa 1/ })).not.toBeInTheDocument();
  });

  it('shows what loaded when one of several installation lookups fails', async () => {
    handler = (url) => {
      if (url.pathname.endsWith('/clients')) {
        return json({ items: [client('c1', 'Alfa'), client('c2', 'Alfa dva')], nextCursor: null });
      }
      return url.searchParams.get('clientId') === 'c2'
        ? json({ code: 'boom', message: 'x' }, 500)
        : json({ items: [installation('i1', 'c1', 'Alfa', 'Kasa 1')], nextCursor: null });
    };
    renderPalette();
    await ready();
    await userEvent.type(input(), 'alf');
    expect(await screen.findByRole('option', { name: /Kasa 1/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Alfa dva' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Instalacije trenutno nisu dostupne'));
  });

  it('says so when the search fails, and keeps the page shortcuts usable', async () => {
    handler = () => json({ code: 'boom', message: 'x' }, 500);
    renderPalette();
    await ready();
    await userEvent.type(input(), 'Proiz');
    expect(await screen.findByRole('alert')).toHaveTextContent('Pretraga nije uspela');
    expect(screen.getByRole('option', { name: /Proizvodi/ })).toBeInTheDocument();
  });

  it('shows the matching pages and actions as you type, without any request', async () => {
    renderPalette();
    await ready();
    await userEvent.type(input(), 'kljuc');
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([expect.stringContaining('Ključevi')]);
  });
});

describe('permissions', () => {
  it('offers every page and quick action to a fully permitted operator', async () => {
    renderPalette();
    await ready();
    for (const name of [/Ključevi/, /Operateri/, /Red događaja/, /Novi klijent/, /Nova pretplata/, /Nova instalacija/]) {
      expect(screen.getByRole('option', { name })).toBeInTheDocument();
    }
    expect(screen.getByRole('option', { name: /Novi klijent/ })).toHaveAttribute('data-href', '/clients?new=1');
  });

  it('hides write actions and gated pages from a read-only operator', async () => {
    permissions = ['client.read', 'installation.read'];
    renderPalette();
    await ready();
    for (const name of [/Novi klijent/, /Nova pretplata/, /Nova instalacija/, /Ključevi/, /Operateri/, /Red događaja/]) {
      expect(screen.queryByRole('option', { name })).not.toBeInTheDocument();
    }
    expect(screen.getByRole('option', { name: /Klijenti/ })).toBeInTheDocument();
  });

  it('offers "Nova uplata" only with invoice.write', async () => {
    renderPalette();
    await ready();
    expect(screen.getByRole('option', { name: /Nova uplata/ })).toHaveAttribute('data-href', '/payments?new=1');
    cleanup();
    permissions = OWNER.filter((p) => p !== 'invoice.write');
    renderPalette();
    await ready();
    expect(screen.getByRole('option', { name: /Novi klijent/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Nova uplata/ })).not.toBeInTheDocument();
  });

  it('does not search clients for an operator who may not read them', async () => {
    permissions = ['product.read'];
    renderPalette();
    await ready();
    await userEvent.type(input(), 'pic');
    await wait(PALETTE_DEBOUNCE_MS + 150);
    expect(searchCalls()).toEqual([]);
  });

  it('searches clients but not installations without installation.read', async () => {
    permissions = ['client.read'];
    renderPalette();
    await ready();
    await userEvent.type(input(), 'pic');
    await screen.findByRole('option', { name: 'Picerija Dorćol' });
    await wait(50);
    expect(calls.some((c) => c.startsWith('installations'))).toBe(false);
  });

  it('offers nothing until it knows who the operator is', async () => {
    let release: (r: Response) => void = () => {};
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>((res) => (release = res)))
    );
    renderPalette();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    release(
      json({ id: 'o', email: 'o@x', name: 'A', roles: [], permissions: [], expiresAt: new Date(Date.now() + 3_600_000).toISOString() })
    );
  });
});

describe('stylesheet contract', () => {
  const css = readFileSync(resolve(__dirname, '../../app/globals.css'), 'utf8');

  it('switches the entry animation off for reduced motion', () => {
    const blocks = css.split('@media (prefers-reduced-motion: reduce)').slice(1);
    expect(blocks.some((b) => /\.palette-card[^}]*\{[^}]*animation: none/.test(b.slice(0, b.indexOf('\n}\n'))))).toBe(true);
  });

  it('keeps the search button reachable on a phone, where there is no Ctrl K', () => {
    expect(css).not.toMatch(/\.search-pill \{\s*display: none/);
    expect(css).toMatch(/@media \(max-width: 900px\)[\s\S]*?\.search-pill > span \{[^}]*clip: rect/);
  });

  /** The text of the first `@media (max-width: <px>px)` block that declares `marker`. */
  function mediaBlock(px: number, marker: string): string {
    const head = `@media (max-width: ${px}px) {`;
    let at = css.indexOf(head);
    while (at >= 0) {
      const body = css.slice(at, css.indexOf('\n}\n', at));
      if (body.includes(marker)) return body;
      at = css.indexOf(head, at + 1);
    }
    return '';
  }

  it('gives every phone touch target 44 px: search button, menu button, close button and result rows', () => {
    const tablet = mediaBlock(900, '.search-pill {');
    expect(tablet).toMatch(/\.search-pill \{[^}]*display: grid[^}]*width: 44px[^}]*height: 44px[^}]*padding: 0/);
    expect(tablet).toMatch(/\.search-pill \{[^}]*place-items: center/);
    const phone = mediaBlock(600, '.palette-close');
    expect(phone).toMatch(/\.palette-close \{[^}]*width: 44px[^}]*height: 44px/);
    expect(phone).toMatch(/\.palette-option \{[^}]*min-height: 44px/);
    expect(css).toMatch(/\.menu-btn \{[^}]*width: 44px[^}]*height: 44px/);
  });

  it('keeps the card inside a 375 px screen', () => {
    expect(css).toMatch(/\.palette-card \{[^}]*width: 100%/);
    expect(css).toMatch(/\.palette-list \{[^}]*overflow-y: auto/);
  });
});
