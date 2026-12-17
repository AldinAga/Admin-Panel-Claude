import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ReleaseTargetDialog, protocolUnknownNote } from '@/components/ReleaseTargetDialog';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const release = (id: string, version: string, channel = 'stable') => ({
  id,
  productId: 'p-1',
  productKey: 'pos',
  version,
  channel,
  artifacts: [{ name: 'site-gateway', ref: 'https://x/bundle.zip', digest: `sha256:${'a'.repeat(64)}` }],
  protocolMin: 2,
  protocolMax: 3,
  notes: '',
  publishedAt: '2026-12-01T10:00:00.000Z',
});
const inst = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id,
  subscriptionId: 's-1',
  clientId: 'c-1',
  clientName: 'Klijent 1',
  productKey: 'pos',
  kind: 'on_prem',
  name,
  status: 'active',
  version: '1.4.2',
  releaseChannel: 'stable',
  lastHeartbeatAt: null,
  createdAt: '2026-10-01T10:00:00.000Z',
  latestRevision: 1,
  latestValidUntil: null,
  ...over,
});
const targetItem = {
  id: 't-1',
  productId: 'p-1',
  productKey: 'pos',
  installationId: null,
  installationName: null,
  channel: 'stable',
  releaseId: 'r-1',
  version: '1.5.0',
  windowStart: null,
  windowEnd: null,
  windowTz: 'Europe/Belgrade',
  updatedAt: '2026-12-07T10:00:00.000Z',
};

let fetchMock: ReturnType<typeof vi.fn>;
let postResponse: () => Response;
const posts = () => fetchMock.mock.calls.filter(([u, init]) => String(u) === '/api/admin/release-targets' && init?.method === 'POST');

beforeEach(() => {
  postResponse = () => json({ target: targetItem, protocolUnknown: 0 });
  fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const u = new URL(url, 'http://x');
    if (u.pathname === '/api/admin/releases') return json({ items: [release('r-1', '1.5.0'), release('r-2', '1.6.0-beta', 'beta')], nextCursor: null });
    if (u.pathname === '/api/admin/installations') {
      return json({
        items: [inst('i-1', 'Restoran Centar'), inst('i-2', 'Bar Dorćol'), inst('i-3', 'Stara kasa', { status: 'revoked' }), inst('i-4', 'Hosted', { kind: 'hosted' })],
        nextCursor: null,
      });
    }
    if (u.pathname === '/api/admin/release-targets' && init?.method === 'POST') return postResponse();
    return json({ code: 'not_found', message: 'nema' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderDialog(onClose = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ReleaseTargetDialog productId="p-1" onClose={onClose} />
    </QueryClientProvider>
  );
  return onClose;
}
async function pickRelease() {
  await screen.findByRole('option', { name: '1.5.0 (Stabilan)' });
  fireEvent.change(screen.getByLabelText('Izdanje'), { target: { value: 'r-1' } });
}

describe('ReleaseTargetDialog', () => {
  it('posts the exact channel body, with the window and its timezone', async () => {
    const onClose = renderDialog();
    await pickRelease();
    fireEvent.change(screen.getByLabelText('Kanal'), { target: { value: 'beta' } });
    fireEvent.change(screen.getByLabelText('Od'), { target: { value: '22:00' } });
    fireEvent.change(screen.getByLabelText('Do'), { target: { value: '05:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Postavi' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(posts()).toHaveLength(1);
    expect(JSON.parse(String(posts()[0][1].body))).toEqual({
      releaseId: 'r-1',
      channel: 'beta',
      windowStart: '22:00',
      windowEnd: '05:00',
      windowTz: 'Europe/Belgrade',
    });
  });

  it('posts an installation target without a window, offering only live on-prem installations matching the search', async () => {
    const onClose = renderDialog();
    await pickRelease();
    fireEvent.change(screen.getByLabelText('Za'), { target: { value: 'installation' } });
    await screen.findByRole('option', { name: 'Restoran Centar (Klijent 1)' });
    expect(screen.queryByRole('option', { name: /Stara kasa/ })).toBeNull();
    expect(screen.queryByRole('option', { name: /Hosted/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('Pretraga instalacija'), { target: { value: 'dorć' } });
    expect(screen.queryByRole('option', { name: /Restoran Centar/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('Instalacija'), { target: { value: 'i-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Postavi' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(JSON.parse(String(posts()[0][1].body))).toEqual({ releaseId: 'r-1', installationId: 'i-2' });
  });

  it('shows the 409 protocol_incompatible message inline and stays open', async () => {
    postResponse = () => json({ code: 'protocol_incompatible', message: '2 instalacije imaju nekompatibilan protokol.' }, 409);
    const onClose = renderDialog();
    await pickRelease();
    fireEvent.click(screen.getByRole('button', { name: 'Postavi' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('2 instalacije imaju nekompatibilan protokol.');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Postavi' })).toBeEnabled();
  });

  it('shows the 422 window_invalid message inline', async () => {
    postResponse = () => json({ code: 'window_invalid', message: 'Prozor je neispravan.' }, 422);
    renderDialog();
    await pickRelease();
    fireEvent.change(screen.getByLabelText('Od'), { target: { value: '10:00' } });
    fireEvent.change(screen.getByLabelText('Do'), { target: { value: '10:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Postavi' }));
    expect(await screen.findByText('Prozor je neispravan.')).toBeInTheDocument();
  });

  it('refuses a half-filled window without calling the API', async () => {
    renderDialog();
    await pickRelease();
    fireEvent.change(screen.getByLabelText('Od'), { target: { value: '22:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Postavi' }));
    expect(await screen.findByText('Unesite oba kraja prozora ili nijedan.')).toBeInTheDocument();
    expect(posts()).toHaveLength(0);
  });

  it('sends one request on a double click', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/admin/release-targets' && init?.method === 'POST') await gate;
      return base(url, init);
    });
    const onClose = renderDialog();
    await pickRelease();
    const submit = screen.getByRole('button', { name: 'Postavi' });
    fireEvent.click(submit);
    fireEvent.click(submit);
    release();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(posts()).toHaveLength(1);
  });

  it('warns that installations without a protocol version still get the target, and closes only on request', async () => {
    postResponse = () => json({ target: targetItem, protocolUnknown: 3 });
    const onClose = renderDialog();
    await pickRelease();
    fireEvent.click(screen.getByRole('button', { name: 'Postavi' }));
    expect(await screen.findByRole('status')).toHaveTextContent('3 instalacije još nisu javile verziju protokola');
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Zatvori' }));
    expect(onClose).toHaveBeenCalled();
  });
});

describe('protocolUnknownNote', () => {
  it.each([
    [1, '1 instalacija još nije javila'],
    [3, '3 instalacije još nisu javile'],
    [5, '5 instalacija još nije javilo'],
    [11, '11 instalacija još nije javilo'],
    [21, '21 instalacija još nije javila'],
    [12, '12 instalacija još nije javilo'],
  ])('uses the right Serbian form for %i', (n, start) => {
    expect(protocolUnknownNote(n).startsWith(start)).toBe(true);
  });
});
