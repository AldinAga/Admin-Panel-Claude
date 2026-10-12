import { createPrivateKey, randomBytes, randomUUID, sign } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { canonicalRequest, generateSigningKeyPair, toBase64Url, type RequestParts } from '@platform/licensing';
import type { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { issueLicense } from '../src/licenses/license-issuer';
import type { KeysService } from '../src/keys/keys.service';
import { seedSubscription, type Seed } from './license-fixtures';

export interface ActivatedInstallation {
  installationId: string;
  subscriptionId: string;
  seed: Seed;
  privateKeyPem: string;
  publicKey: string;
}

// What an activation leaves behind, with a key pair the spec holds: an active
// installation bound to `publicKey` and a first licence (revision 1). Skips the
// HTTP activation on purpose so a spec can pick the subscription's state; one
// spec still activates through the real endpoint to prove the two fit.
// Needs a rotated signing key in `keys` when `withLicense` is true.
export async function activatedInstallation(
  db: Db,
  keys: KeysService,
  opts: { seed?: Seed; status?: string; installationStatus?: string; withLicense?: boolean; leaseDays?: number; remainingDays?: number } = {},
): Promise<ActivatedInstallation> {
  const seed = opts.seed ?? (await seedSubscription(db, { now: new Date(), status: opts.status, leaseDays: opts.leaseDays }));
  const pair = generateSigningKeyPair();
  const [inst] = await db
    .insert(schema.installation)
    .values({
      subscriptionId: seed.subscriptionId,
      kind: 'on_prem',
      name: 'Lokal',
      // Issued as active (the issuer refuses anything else); moved to the
      // requested status afterwards.
      status: opts.installationStatus === 'pending' ? 'pending' : 'active',
      publicKey: pair.publicKey,
    })
    .returning();
  if (opts.withLicense !== false) {
    // The licence table is append-only, so "10 days of the lease left" is
    // produced by issuing it in the past (the signing key is moved back first,
    // or the issuer would clamp issued_at up to the key's start).
    const leaseDays = opts.leaseDays ?? 30;
    const ageMs = opts.remainingDays === undefined ? 0 : (leaseDays - opts.remainingDays) * 86_400_000;
    const at = new Date(Date.now() - ageMs);
    if (ageMs > 0) await db.update(schema.signingKey).set({ activeFrom: new Date(at.getTime() - 3_600_000) });
    await db.transaction((tx) => issueLicense(tx, inst.id, keys, at));
  }
  if (opts.installationStatus && opts.installationStatus !== 'active' && opts.installationStatus !== 'pending') {
    await db.update(schema.installation).set({ status: opts.installationStatus }).where(eq(schema.installation.id, inst.id));
  }
  return {
    installationId: inst.id,
    subscriptionId: seed.subscriptionId,
    seed,
    privateKeyPem: pair.privateKeyPem,
    publicKey: pair.publicKey,
  };
}

export interface SignedOptions {
  method?: string;
  path: string;
  body?: string;
  timestamp?: string;
  nonce?: string;
  // Sign with another key / claim another id, to model a forger.
  signWith?: string;
  installationId?: string;
  // Sign these bytes instead of the ones that are sent.
  signedBody?: string;
}

export const newNonce = () => randomBytes(18).toString('base64url');

// Signs the canonical string directly instead of through the SDK's signRequest:
// these tests deliberately send malformed nonces and timestamps to prove the
// guard refuses them, and signRequest would (rightly) refuse to produce those.
function signCanonical(parts: RequestParts, privateKeyPem: string): string {
  return toBase64Url(sign(null, Buffer.from(canonicalRequest(parts), 'utf8'), createPrivateKey(privateKeyPem)));
}

// The four headers (plus the body to send) for one signed request.
export function signedRequest(inst: ActivatedInstallation, o: SignedOptions) {
  const method = o.method ?? 'GET';
  const timestamp = o.timestamp ?? new Date().toISOString();
  const nonce = o.nonce ?? newNonce();
  const body = o.body ?? '';
  const parts: RequestParts = {
    method,
    pathWithQuery: o.path,
    timestamp,
    nonce,
    body: Buffer.from(o.signedBody ?? body, 'utf8'),
  };
  return {
    method,
    path: o.path,
    body,
    headers: {
      'X-Installation-Id': o.installationId ?? inst.installationId,
      'X-Timestamp': timestamp,
      'X-Nonce': nonce,
      'X-Signature': signCanonical(parts, o.signWith ?? inst.privateKeyPem),
    },
  };
}

export const unknownInstallationId = () => randomUUID();
