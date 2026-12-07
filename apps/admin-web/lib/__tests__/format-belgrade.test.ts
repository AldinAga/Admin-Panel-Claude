import { describe, expect, it } from 'vitest';
import { belgradeDay, formatDate } from '@/lib/format';

describe('Belgrade day', () => {
  it('is the Belgrade calendar day whatever the browser zone is', () => {
    expect(belgradeDay(new Date('2026-12-07T23:30:00Z'))).toBe('2026-12-08'); // CET, UTC+1
    expect(belgradeDay(new Date('2026-06-30T22:30:00Z'))).toBe('2026-07-01'); // CEST, UTC+2
    expect(belgradeDay(new Date('2026-12-07T22:59:00Z'))).toBe('2026-12-07');
  });

  it('shows a timestamp as its Belgrade day and leaves a bare date alone', () => {
    expect(formatDate('2026-12-07T23:30:00.000Z')).toBe('08.12.2026');
    expect(formatDate('2026-12-08')).toBe('08.12.2026');
    expect(formatDate('nije datum')).toBe('nije datum');
  });
});
