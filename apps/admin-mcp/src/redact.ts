// Nothing long-lived and secret may reach the model: whatever admin-api answers, these fields and values are
// replaced before the answer leaves this server. One-time codes meant for a customer (activation code, owner
// invitation code) are not matched on purpose. This is a second line: the tools that would mint such secrets
// (operators, service tokens, API keys) are not registered at all.

const SECRET_KEY = /secret|otpauth|private|password|passwd|recovery|api_?key|^token$|^(access|refresh|bearer|session|auth)_?token$/i;
const SECRET_VALUE = /otpauth:\/\/\S*|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)|\b(?:mk|pk|sk)_[A-Za-z0-9_-]{16,}/g;

export const REMOVED = '[removed]';

export function scrubString(s: string): string {
  return s.replace(SECRET_VALUE, REMOVED);
}

export function scrubValue(v: unknown): unknown {
  if (typeof v === 'string') return scrubString(v);
  if (Array.isArray(v)) return v.map(scrubValue);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = SECRET_KEY.test(k) ? REMOVED : scrubValue(val);
    return out;
  }
  return v;
}

export function scrubText(text: string): string {
  try {
    return JSON.stringify(scrubValue(JSON.parse(text)));
  } catch {
    return scrubString(text);
  }
}
