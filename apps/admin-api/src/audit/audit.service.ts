import { Injectable } from '@nestjs/common';
import { Tx } from '../db/database.module';
import * as schema from '../db/schema';

export interface AuditEventInput {
  actorType: 'operator' | 'system' | 'service';
  actorId: string | null;
  // Convention: <entity>.<verb>, e.g. client.create, subscription.update.
  action: string;
  entityType: string;
  // null when the event concerns no known entity (a login attempt for an unknown email).
  entityId: string | null;
  before: unknown;
  after: unknown;
  ip?: string;
}

// Keys that must never reach the audit trail. A key is dropped when its name,
// lower-cased with underscores removed, contains one of these fragments, so
// password_hash, passwordHash, client_secret, apiToken and privateKey are all
// caught. totplaststep is a replay marker, not a secret word, so it is listed
// separately. Callers are expected to build before/after from an explicit
// allow-list of fields; this is the backstop for the day someone passes a whole row.
// Names that are a secret only as a WHOLE word are matched exactly: "key" or "code" as a fragment would drop
// productKey, moduleKey, apiKeyId, errorCode, postalCode, activationCodeExpiresAt from the trail.
const SECRET_FRAGMENTS = ['secret', 'token', 'password', 'private', 'totplaststep', 'otpauth', 'credential'];
const SECRET_NAMES = new Set(['apikey', 'xapikey', 'authorization', 'cookie', 'setcookie', 'activationcode', 'recoverycode', 'passwd']);
const isSecretKey = (k: string) => {
  const n = k.replace(/[_-]/g, '').toLowerCase();
  return SECRET_NAMES.has(n) || SECRET_FRAGMENTS.some((f) => n.includes(f));
};

function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (value instanceof Date) return value.toISOString();
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (isSecretKey(k)) continue;
      out[k] = scrub(v);
    }
    return out;
  }
  return value;
}

@Injectable()
export class AuditService {
  // Takes the caller's transaction instead of opening its own connection: the
  // audit row and the change it describes commit or roll back together, so
  // there is never a change without a record nor a record of a change that
  // did not happen.
  async record(tx: Tx, e: AuditEventInput): Promise<void> {
    await tx.insert(schema.auditEvent).values({
      actorType: e.actorType,
      actorId: e.actorId,
      action: e.action,
      entityType: e.entityType,
      entityId: e.entityId,
      // undefined and null both mean "no value" and are stored as SQL NULL.
      before: e.before == null ? null : scrub(e.before),
      after: e.after == null ? null : scrub(e.after),
      ip: e.ip ?? null,
    });
  }
}
