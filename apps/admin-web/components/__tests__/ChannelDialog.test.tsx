import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ChannelDialog } from '@/components/ChannelDialog';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

let fetchMock: ReturnType<typeof vi.fn>;
let patchResponse: () => Response;
beforeEach(() => {
  patchResponse = () => json({ id: 'i-1', releaseChannel: 'beta' });
  fetchMock = vi.fn().mockImplementation(async () => patchResponse());
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderDialog(current: string | null = 'stable', onClose = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ChannelDialog installationId="i-1" current={current} onClose={onClose} />
    </QueryClientProvider>
  );
  return onClose;
}

describe('ChannelDialog', () => {
  it('starts on the current channel and PATCHes the chosen one', async () => {
    const onClose = renderDialog('stable');
    expect(screen.getByLabelText('Kanal izdanja')).toHaveValue('stable');
    fireEvent.change(screen.getByLabelText('Kanal izdanja'), { target: { value: 'beta' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/admin/installations/i-1/channel');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body)).toEqual({ channel: 'beta' });
  });

  it('shows the API message and stays open on failure', async () => {
    patchResponse = () => json({ code: 'installation_not_found', message: 'Instalacija ne postoji.' }, 404);
    const onClose = renderDialog('beta');
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Instalacija ne postoji.');
    expect(onClose).not.toHaveBeenCalled();
  });
});
