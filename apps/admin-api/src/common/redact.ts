// Removes secrets that sit inside a free-text VALUE (an error message, a stack trace, a log line).
// Key-based scrubbing (audit, crash context) cannot see these: the key is "message", the secret is in the text.
// Patterns are narrow on purpose: a long random string that is not one of these shapes is left alone.

export const REDACTED = '[redacted]';

const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const OTPAUTH = /otpauth:\/\/\S+/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const AUTH_HEADER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const PRODUCT_KEY = /\b(?:mk|pk|sk)_[A-Za-z0-9_-]{16,}/g;
// name=value or name: value, inside a URL query, a header dump or a config line. A bare "key" is not listed:
// it would hit "primary key", "productKey=pos" and the like; only api_key, api-key and apikey count.
const NAMED_SECRET = /\b([A-Za-z0-9_]*(?:token|secret|password|passwd|api[_-]?key)|authorization|cookie)(\s*[=:]\s*)("?)[^\s&"';,)]{4,}\3/gi;

export function redactText(text: string): string {
  return text
    .replace(PEM, REDACTED)
    .replace(OTPAUTH, REDACTED)
    .replace(JWT, REDACTED)
    .replace(AUTH_HEADER, (_m, scheme: string) => `${scheme} ${REDACTED}`)
    .replace(PRODUCT_KEY, REDACTED)
    .replace(NAMED_SECRET, (_m, name: string, sep: string) => `${name}${sep}${REDACTED}`);
}
