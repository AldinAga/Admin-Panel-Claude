import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getStoredMode, THEME_STORAGE_KEY } from '@/lib/theme';

/**
 * Before the redesign the choice was kept under `theme`. An operator who picked dark then would otherwise be put
 * back on "system" by the new `lg-theme` key, so the first read carries the old choice over, once.
 */
const OLD_KEY = 'theme';

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
});

describe('getStoredMode: the old `theme` key', () => {
  it('carries a valid old choice over to lg-theme and removes the old key', () => {
    window.localStorage.setItem(OLD_KEY, 'dark');
    expect(getStoredMode()).toBe('dark');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(window.localStorage.getItem(OLD_KEY)).toBeNull();
  });

  it('never overrides a choice already made under the new key, but still drops the old key', () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, 'light');
    window.localStorage.setItem(OLD_KEY, 'dark');
    expect(getStoredMode()).toBe('light');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
    expect(window.localStorage.getItem(OLD_KEY)).toBeNull();
  });

  it('ignores (and removes) an old value that is not a theme mode', () => {
    window.localStorage.setItem(OLD_KEY, 'purple');
    expect(getStoredMode()).toBe('system');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(OLD_KEY)).toBeNull();
  });

  it('reads once: a second call is served from lg-theme', () => {
    window.localStorage.setItem(OLD_KEY, 'light');
    getStoredMode();
    window.localStorage.setItem(OLD_KEY, 'dark');
    // The old key reappearing later (another tab running an old build) must not flip the choice again.
    expect(getStoredMode()).toBe('light');
  });

  it('follows the OS instead of throwing when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(getStoredMode()).toBe('system');
  });

  it('follows the OS instead of throwing when only the migration write fails', () => {
    window.localStorage.setItem(OLD_KEY, 'dark');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(() => getStoredMode()).not.toThrow();
  });
});
