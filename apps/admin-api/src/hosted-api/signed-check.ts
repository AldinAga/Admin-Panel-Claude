import { createPrivateKey, sign } from 'node:crypto';
import { canonicalize, toBase64Url, type Signer } from '@platform/licensing';
import type { LimitValue } from '../plans/entitlements';

// A licence check answers "what does this client hold right now", so the signed
// statement is short-lived: a captured answer stops being accepted after this.
export const CHECK_MAX_AGE_MS = 10 * 60_000;

// Signed bytes of a licence-check answer. Every field is always present (null
// when it does not apply) because canonical JSON cannot carry `undefined`.
// `type` separates it from licences and key sets, which share the signing key.
export interface LicenseCheckPayload {
  type: 'license_check';
  product: string;
  client_id: string;
  installation_id: string | null;
  nonce: string | null;
  // The same values as the unsigned `status`: active | expired | suspended | none | error.
  result: 'active' | 'expired' | 'suspended' | 'none' | 'error';
  subscription_status: string | null;
  modules: string[];
  limits: Record<string, LimitValue>;
  current_period_end: string | null;
  grace_until: string | null;
  error_code: string | null;
  issued_at: string;
  expires_at: string;
}

export interface SignedLicenseCheck {
  format: 1;
  key_id: string;
  payload: LicenseCheckPayload;
  signature: string;
}

// @platform/licensing does not export its generic signer (only signLicense and
// signKeySet, which validate their own payload shapes), so this is the same
// scheme in three lines: Ed25519 over the RFC 8785 canonical JSON of the
// payload, base64url. verifyPayloadSignature from the package verifies it.
export function signLicenseCheck(payload: LicenseCheckPayload, signer: Signer): SignedLicenseCheck {
  const signature = sign(null, Buffer.from(canonicalize(payload), 'utf8'), createPrivateKey(signer.privateKeyPem));
  return { format: 1, key_id: signer.keyId, payload, signature: toBase64Url(signature).slice(0, 0) };
}
