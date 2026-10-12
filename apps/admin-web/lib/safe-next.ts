const FALLBACK = '/dashboard';

/**
 * Accepts the post-login redirect target only when it is a same-origin path.
 * `//host` and `/\host` are protocol-relative URLs in browsers, and tab/newline
 * characters are stripped by URL parsers (so `/\t/evil.com` becomes `//evil.com`),
 * hence control characters are refused too. Anything else falls back to the dashboard.
 */
export function safeNext(value: string | null | undefined): string {
  if (!value || value[0] !== '/') return FALLBACK;
  if (value[1] === '/' || value[1] === '\\') return FALLBACK;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return FALLBACK;
  return value;
}
