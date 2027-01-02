// Removes secrets that sit inside a free-text VALUE (an error message, a stack trace, a log line).
// Key-based scrubbing (audit, crash context) cannot see these: the key is "message", the secret is in the text.
// Patterns are narrow on purpose: a long random string that is not one of these shapes is left alone.

export const REDACTED = '[redacted]';

const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const OTPAUTH = /otpauth:\/\/\S+/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const AUTH_HEADER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const PRODUCT_KEY = /\b(?:mk|pk|sk)_[A-Za-z0-9_-]{16,}/g;
// name=value, name: value and JSON / escaped-JSON forms ("token":"x", \"apiKey\":\"x\"), inside a URL query, a header dump
// or a config line. A quoted value is taken up to its closing quote, so a password with a comma is removed whole.
// A bare "key" is not listed: it would hit "primary key", "productKey=pos" and the like; only api_key, api-key, apikey count.
const NAMED_SECRET = /\b([A-Za-z0-9_]*(?:token|secret|password|passwd|api[_-]?key)|authorization|cookie)(\\?["']?)(\s*[=:]\s*)(?:(\\?["'])[^"'\\\r\n]{4,}|[^\s&"';,)\\]{4,})/gi;
// A header holds several values ("cookie: a=1; sid=..."), so everything up to the end of the line goes.
const HEADER_LINE = /\b((?:set-)?cookie|authorization)(\s*:\s*)[^\r\n]+/gi;
// scheme://user:password@host and scheme://:password@host (postgres, redis, https, amqp ...).
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:@\/?#]*):[^\s@\/?#]+@/gi;

export function redactText(text: string): string {
  return text
    .replace(PEM, REDACTED)
    .replace(OTPAUTH, REDACTED)
    .replace(HEADER_LINE, (_m, name: string, sep: string) => `${name}${sep}${REDACTED}`)
    .replace(URL_PASSWORD, (_m, head: string) => `${head}:${REDACTED}@`)
    .replace(JWT, REDACTED)
    .replace(AUTH_HEADER, (_m, scheme: string) => `${scheme} ${REDACTED}`)
    .replace(PRODUCT_KEY, REDACTED)
    .replace(NAMED_SECRET, (_m, name: string, closeQuote: string, sep: string, openQuote?: string) => `${name}${closeQuote}${sep}${openQuote ?? ''}${REDACTED}`);
}
