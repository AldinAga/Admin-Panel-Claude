import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyText } from '@/lib/clipboard';

function setEnv({ clipboard, secure }: { clipboard: unknown; secure: boolean }) {
  Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
  Object.defineProperty(window, 'isSecureContext', { value: secure, configurable: true });
}

describe('copyText', () => {
  afterEach(() => {
    setEnv({ clipboard: undefined, secure: true });
    vi.restoreAllMocks();
  });

  it('uses the Clipboard API in a secure context', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setEnv({ clipboard: { writeText }, secure: true });
    const exec = vi.fn();
    document.execCommand = exec;
    expect(await copyText('abc')).toBe(true);
    expect(writeText).toHaveBeenCalledWith('abc');
    expect(exec).not.toHaveBeenCalled();
  });

  it('falls back to execCommand when navigator.clipboard is undefined and cleans up', async () => {
    setEnv({ clipboard: undefined, secure: false });
    let copied: string | undefined;
    document.execCommand = vi.fn(() => {
      copied = (document.activeElement as HTMLTextAreaElement).value;
      return true;
    });
    expect(await copyText('plain-http')).toBe(true);
    expect(document.execCommand).toHaveBeenCalledWith('copy');
    expect(copied).toBe('plain-http');
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('falls back when the Clipboard API rejects', async () => {
    setEnv({ clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) }, secure: true });
    document.execCommand = vi.fn(() => true);
    expect(await copyText('x')).toBe(true);
    expect(document.execCommand).toHaveBeenCalledWith('copy');
  });

  it('returns false when both paths fail', async () => {
    setEnv({ clipboard: undefined, secure: false });
    document.execCommand = vi.fn(() => false);
    expect(await copyText('x')).toBe(false);
    expect(document.querySelector('textarea')).toBeNull();
  });
});
