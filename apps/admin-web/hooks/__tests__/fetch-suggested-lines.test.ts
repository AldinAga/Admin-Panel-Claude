import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.fn();
vi.mock('@/lib/api', () => ({ api: (...args: unknown[]) => api(...args), ApiError: class extends Error {} }));

import { fetchSuggestedLines } from '@/hooks/useBankImports';

beforeEach(() => api.mockReset());

describe('fetchSuggestedLines', () => {
  it('reads an import of the 5000-row maximum: 50 pages of the 100 lines the server allows', async () => {
    const limits = new Set<string | null>();
    api.mockImplementation(async (...args: unknown[]) => {
      const qs = new URLSearchParams(String(args[1]).split('?')[1]);
      limits.add(qs.get('limit'));
      const page = Number(qs.get('cursor') ?? 0);
      return { items: Array.from({ length: 100 }, (_, i) => ({ id: `l-${page * 100 + i}` })), nextCursor: page === 49 ? null : String(page + 1) };
    });
    const all = await fetchSuggestedLines('imp-1');
    expect(all).toHaveLength(5000);
    expect(api).toHaveBeenCalledTimes(50);
    expect([...limits]).toEqual(['100']);
  });

  it('gives up with a message when the cursor never ends', async () => {
    api.mockResolvedValue({ items: [], nextCursor: 'again' });
    await expect(fetchSuggestedLines('imp-1')).rejects.toThrow(/Izvod ima više stavki/);
  });
});
