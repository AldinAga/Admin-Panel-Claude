import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { RightsPreview, type PreviewRequest, type PreviewState } from '@/components/RightsPreview';
import type { Catalogue } from '@/lib/schemas';

const catalogue: Catalogue = {
  modules: [
    { key: 'base', name: 'Osnova', description: null, dependsOn: [], core: true, remoteToggle: true, deprecated: false },
    { key: 'kds', name: 'Kuhinjski ekran', description: null, dependsOn: [], core: false, remoteToggle: true, deprecated: false },
    { key: 'reports', name: 'Izveštaji', description: null, dependsOn: ['kds'], core: false, remoteToggle: true, deprecated: false },
  ],
  limitTypes: [{ key: 'devices', name: 'Uređaji', unit: 'kom', deprecated: false }],
  manifests: [],
};

const request = (planId: string): PreviewRequest => ({
  subscriptionId: 's-1',
  planId,
  extraModules: [],
  removedModules: [],
  limitOverrides: {},
  status: 'active',
});

const okBody = (over: Record<string, unknown> = {}) => ({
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

// A bare response object: the real Response's body stream does not play well with fake timers.
const reply = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  text: async () => JSON.stringify(body),
  json: async () => body,
});

type Deferred = { resolve: (v: ReturnType<typeof reply>) => void };
let fetchMock: ReturnType<typeof vi.fn>;
let pending: Deferred[];

beforeEach(() => {
  // Only the timers the component uses; faking microtask sources would stall the promise chain.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  pending = [];
  fetchMock = vi.fn().mockImplementation(
    () => new Promise((resolve) => pending.push({ resolve })),
  );
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const answer = (i: number, r: ReturnType<typeof reply>) => act(async () => { pending[i].resolve(r); });

describe('RightsPreview', () => {
  it('waits 400 ms after the last change before asking, and sends one request for a burst of changes', async () => {
    const { rerender } = render(<RightsPreview request={request('a')} catalogue={catalogue} onStateChange={() => {}} />);
    await tick(399);
    expect(fetchMock).not.toHaveBeenCalled();
    rerender(<RightsPreview request={request('b')} catalogue={catalogue} onStateChange={() => {}} />);
    await tick(399);
    expect(fetchMock).not.toHaveBeenCalled();
    await tick(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ subscriptionId: 's-1', planId: 'b' });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/admin/subscriptions/preview');
  });

  it('shows added and removed modules, changed limits and the affected installations', async () => {
    render(<RightsPreview request={request('a')} catalogue={catalogue} onStateChange={() => {}} />);
    await tick(400);
    await answer(0, reply(okBody({ added: ['reports'], removed: ['kds'], limitsChanged: ['devices'], affectedInstallations: 2 })));
    expect(screen.getByText('Pogođene instalacije: 2')).toBeInTheDocument();
    expect(screen.getByText(/Dodati moduli/)).toHaveTextContent('Izveštaji');
    expect(screen.getByText(/Uklonjeni moduli/)).toHaveTextContent('Kuhinjski ekran');
    expect(screen.getByText(/Promenjeni limiti/)).toHaveTextContent('Uređaji (kom): 5');
  });

  it('does not let a slower, older answer overwrite the newer one', async () => {
    const states: PreviewState[] = [];
    const { rerender } = render(
      <RightsPreview request={request('a')} catalogue={catalogue} onStateChange={(s) => states.push(s)} />,
    );
    await tick(400); // request A goes out and stays unanswered
    rerender(<RightsPreview request={request('b')} catalogue={catalogue} onStateChange={(s) => states.push(s)} />);
    await tick(400); // request B goes out
    expect(pending).toHaveLength(2);

    await answer(1, reply(okBody({ affectedInstallations: 7 })));
    expect(screen.getByText('Pogođene instalacije: 7')).toBeInTheDocument();
    // The older request finally answers - with a refusal that must not replace the newer result.
    await answer(0, reply({ ok: false, code: 'module_dependency', detail: 'stari odgovor' }));
    expect(screen.getByText('Pogođene instalacije: 7')).toBeInTheDocument();
    expect(screen.queryByText(/stari odgovor/)).toBeNull();
    expect(states.at(-1)).toMatchObject({ kind: 'ok' });
  });

  it('drops an answer that arrives after a newer change but before its debounce fires', async () => {
    const { rerender } = render(<RightsPreview request={request('a')} catalogue={catalogue} onStateChange={() => {}} />);
    await tick(400);
    rerender(<RightsPreview request={request('b')} catalogue={catalogue} onStateChange={() => {}} />);
    await answer(0, reply(okBody({ affectedInstallations: 9 })));
    expect(screen.queryByText('Pogođene instalacije: 9')).toBeNull();
  });

  it('explains a refusal by its code and reports it to the form', async () => {
    const onStateChange = vi.fn();
    render(<RightsPreview request={request('a')} catalogue={catalogue} onStateChange={onStateChange} />);
    expect(onStateChange).toHaveBeenLastCalledWith({ kind: 'pending' });
    await tick(400);
    await answer(0, reply({ ok: false, code: 'module_dependency', detail: 'Modul "reports" zavisi od "kds".' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Izabrani moduli zavise od modula koji nisu uključeni.');
    expect(screen.getByRole('alert')).toHaveTextContent('Modul "reports" zavisi od "kds".');
    expect(onStateChange).toHaveBeenLastCalledWith({ kind: 'refused', code: 'module_dependency', detail: 'Modul "reports" zavisi od "kds".' });
  });

  it('shows the API message as received for a code it has no text for', async () => {
    render(<RightsPreview request={request('a')} catalogue={catalogue} onStateChange={() => {}} />);
    await tick(400);
    await answer(0, reply({ ok: false, code: 'brand_new_rule', detail: 'Nova poruka sa servera.' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Nova poruka sa servera.');
  });

  it('reports a failed preview request as an error, not as a pass', async () => {
    const onStateChange = vi.fn();
    render(<RightsPreview request={request('a')} catalogue={catalogue} onStateChange={onStateChange} />);
    await tick(400);
    await answer(0, reply({ code: 'validation_error', message: 'Neispravan zahtev.' }, 400));
    expect(screen.getByRole('alert')).toHaveTextContent('Neispravan zahtev.');
    expect(onStateChange).toHaveBeenLastCalledWith({ kind: 'error', message: 'Neispravan zahtev.' });
  });

  it('asks nothing without a request (no plan chosen yet)', async () => {
    const onStateChange = vi.fn();
    render(<RightsPreview request={null} catalogue={catalogue} onStateChange={onStateChange} />);
    await tick(1000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onStateChange).toHaveBeenLastCalledWith({ kind: 'idle' });
  });
});
