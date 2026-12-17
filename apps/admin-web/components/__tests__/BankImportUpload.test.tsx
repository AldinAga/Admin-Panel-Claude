import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BankImportUpload } from '@/components/BankImportUpload';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const imported = { id: 'imp-1', filename: 'izvod.csv', createdAt: '2026-12-01T10:00:00.000Z', lineCount: 3, creditCount: 2, skippedDebits: 1, duplicates: 0, posted: 0, suggested: 1, unmatched: 1, ignored: 0 };
let fetchMock: ReturnType<typeof vi.fn>;
let respond: () => Response;

beforeEach(() => {
  respond = () => json(imported, 201);
  fetchMock = vi.fn().mockImplementation(async () => respond());
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

// jsdom's File has no arrayBuffer() in every version; the component only needs this one method.
function csv(content: string | Uint8Array, name = 'izvod.csv', size?: number) {
  const bytes = new Uint8Array(typeof content === 'string' ? new TextEncoder().encode(content) : content);
  const file = new File([bytes], name, { type: 'text/csv' });
  Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
  if (size !== undefined) Object.defineProperty(file, 'size', { value: size });
  return file;
}

function setup(onUploaded = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <BankImportUpload onUploaded={onUploaded} />
    </QueryClientProvider>
  );
  return { onUploaded, input: screen.getByLabelText('CSV izvod') as HTMLInputElement };
}

describe('BankImportUpload', () => {
  it('refuses a 600 KiB file without sending a request', async () => {
    const { input } = setup();
    fireEvent.change(input, { target: { files: [csv('x', 'veliki.csv', 600 * 1024)] } });
    expect(await screen.findByText('Fajl je veći od 512 KiB.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Uvezi izvod' }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends the raw bytes as contentBase64, including a Windows-1250 byte, and clears the input for a re-pick', async () => {
    const { input } = setup();
    const bytes = new Uint8Array([0x6a, 0x65, 0x9a, 0x0a]); // 0x9a is 's with caron' in Windows-1250, invalid UTF-8
    fireEvent.change(input, { target: { files: [csv(bytes)] } });
    await screen.findByText('izvod.csv');
    fireEvent.click(screen.getByRole('button', { name: 'Uvezi izvod' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ filename: 'izvod.csv', contentBase64: btoa('je\x9a\n') });
    await screen.findByText(/Uvezeno stavki/);
    expect(input.value).toBe('');
  });

  it('posts the file name and content of a small file', async () => {
    const { input, onUploaded } = setup();
    const content = 'datum;iznos;valuta\n01.12.2026;1.200,00;RSD\n';
    fireEvent.change(input, { target: { files: [csv(content)] } });
    await screen.findByText('izvod.csv');
    fireEvent.click(screen.getByRole('button', { name: 'Uvezi izvod' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/admin/bank-imports');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ filename: 'izvod.csv', contentBase64: btoa(content) });
    await waitFor(() => expect(onUploaded).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/Uvezeno stavki: 3/)).toBeTruthy();
  });

  it('renders the import_exists message from the server', async () => {
    respond = () => json({ code: 'import_exists', message: 'Ovaj izvod je već uvezen.' }, 409);
    const { input, onUploaded } = setup();
    fireEvent.change(input, { target: { files: [csv('a;b\n1;2\n')] } });
    await screen.findByText('izvod.csv');
    fireEvent.click(screen.getByRole('button', { name: 'Uvezi izvod' }));
    expect(await screen.findByText('Ovaj izvod je već uvezen.')).toBeTruthy();
    expect(onUploaded).not.toHaveBeenCalled();
  });

  it('renders the csv_invalid message that names the line', async () => {
    respond = () => json({ code: 'csv_invalid', message: 'Red 4, kolona iznos: neispravan broj.' }, 422);
    const { input } = setup();
    fireEvent.change(input, { target: { files: [csv('a;b\n1;2\n')] } });
    await screen.findByText('izvod.csv');
    fireEvent.click(screen.getByRole('button', { name: 'Uvezi izvod' }));
    expect(await screen.findByText('Red 4, kolona iznos: neispravan broj.')).toBeTruthy();
  });
});
