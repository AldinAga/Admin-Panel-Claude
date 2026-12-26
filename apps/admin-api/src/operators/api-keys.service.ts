import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import { asRecord, rejectUnknownFields, requiredText, unprocessable, UUID } from '../common/validation';
import { parseApiKeyRateLimit } from '../config';
import { DB, Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { FixedWindowLimiter } from './api-key-rate-limit';
import { KEY_SCOPES, KeyScope } from './api-key-scopes';
import { Actor } from './operators.service';
import { SessionsService } from './sessions.service';

// "mk_" plus 32 random bytes as base64url (43 characters). The length differs from a session token (43 characters,
// no prefix), so the two bearer shapes can never be mistaken for each other.
export const API_KEY_BEARER = /^Bearer (mk_[A-Za-z0-9_-]{43})$/;
export const DEFAULT_KEY_DAYS = 90;
export const MAX_KEY_DAYS = 365;
// Unrevoked, unexpired keys one operator may hold; stops a script from filling the table.
export const MAX_ACTIVE_KEYS = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

export const hashKey = (key: string): Buffer => createHash('sha256').update(key).digest();

export interface AuthenticatedKey {
  keyId: string;
  operatorId: string;
  scope: KeyScope[];
  totpSecret: string | null;
  permissions: Set<string>;
}

export interface ApiKeyView {
  id: string;
  name: string;
  keyPrefix: string;
  scope: KeyScope[];
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  status: 'active' | 'expired' | 'revoked';
}

type Row = typeof schema.apiKey.$inferSelect;

const view = (r: Row, now = Date.now()): ApiKeyView => ({
  id: r.id,
  name: r.name,
  keyPrefix: r.keyPrefix,
  scope: r.scope as KeyScope[],
  createdAt: r.createdAt.toISOString(),
  expiresAt: r.expiresAt.toISOString(),
  revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
  lastUsedAt: r.lastUsedAt ? r.lastUsedAt.toISOString() : null,
  status: r.revokedAt ? 'revoked' : r.expiresAt.getTime() <= now ? 'expired' : 'active',
});

// Audit snapshot: explicit fields, never the key or its hash.
const auditView = (r: Row) => ({
  name: r.name,
  keyPrefix: r.keyPrefix,
  scope: r.scope,
  expiresAt: r.expiresAt.toISOString(),
  operatorId: r.operatorId,
});

export function scopeOf(v: unknown): KeyScope[] {
  const bad = () =>
    unprocessable(`Polje "scope" mora biti neprazna lista vrednosti: ${KEY_SCOPES.join(', ')}.`, 'invalid_scope');
  if (!Array.isArray(v) || v.length === 0) throw bad();
  const out: KeyScope[] = [];
  for (const s of v) {
    if (typeof s !== 'string' || !(KEY_SCOPES as readonly string[]).includes(s)) throw bad();
    if (!out.includes(s as KeyScope)) out.push(s as KeyScope);
  }
  return KEY_SCOPES.filter((s) => out.includes(s));
}

export function expiryDaysOf(v: unknown): number {
  if (v === undefined) return DEFAULT_KEY_DAYS;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > MAX_KEY_DAYS) {
    throw unprocessable(`Polje "expiresInDays" mora biti ceo broj od 1 do ${MAX_KEY_DAYS}.`, 'invalid_expiry');
  }
  return v;
}

const notFound = () => new DomainError('api_key_not_found', 'Ključ nije pronađen.', 404);

@Injectable()
export class ApiKeysService {
  private readonly limiter = new FixedWindowLimiter(parseApiKeyRateLimit(process.env), 60_000);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly sessions: SessionsService,
  ) {}

  // Returns the key text ONCE, here. Only its SHA-256 is stored, so it cannot be shown again.
  // sessionId is the session that made the request (required on purpose: a key is never made without one).
  async create(body: unknown, actor: Actor, sessionId: string): Promise<ApiKeyView & { key: string }> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['name', 'scope', 'expiresInDays']);
    const name = requiredText('name', b.name, 80);
    const scope = scopeOf(b.scope);
    const days = expiryDaysOf(b.expiresInDays);
    const key = `mk_${randomBytes(32).toString('base64url')}`;
    const expiresAt = new Date(Date.now() + days * DAY_MS);
    const row = await withTransaction(this.db, async (tx) => {
      // Serialises two simultaneous creations by one operator, so the cap below cannot be passed by a race.
      // Disabling an operator takes the same lock before it revokes their keys, so a key is either made first (and
      // then revoked by the disable) or refused here: never left live on a disabled operator.
      const { rows: locked } = await tx.execute<{ status: string }>(sql`SELECT status FROM operator WHERE id = ${actor.id} FOR UPDATE`);
      if (locked[0]?.status !== 'active') throw new DomainError('operator_inactive', 'Operater nije aktivan.', 403);
      // The guard checked the session a moment ago; a logout or a refresh may have ended it since. Look again here and
      // hold the row (FOR SHARE blocks a revoke until this commits), so a key is never made by a session that is gone.
      const { rows: live } = UUID.test(sessionId)
        ? await tx.execute(sql`SELECT 1 FROM operator_session
            WHERE id = ${sessionId} AND operator_id = ${actor.id} AND revoked_at IS NULL
              AND expires_at > now() AND absolute_expires_at > now() FOR SHARE`)
        : { rows: [] };
      if (live.length !== 1) throw new DomainError('session_invalid', 'Sesija nije važeća. Prijavite se ponovo.', 401);
      const [{ n }] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.apiKey)
        .where(and(eq(schema.apiKey.operatorId, actor.id), isNull(schema.apiKey.revokedAt), gt(schema.apiKey.expiresAt, sql`now()`)));
      if (n >= MAX_ACTIVE_KEYS) {
        throw new DomainError('too_many_keys', `Najviše ${MAX_ACTIVE_KEYS} aktivnih ključeva po operateru. Opozovite neki koji vam ne treba.`, 409);
      }
      const [created] = await tx
        .insert(schema.apiKey)
        .values({
          operatorId: actor.id,
          name,
          keyHash: hashKey(key),
          keyPrefix: key.slice(0, 11),
          scope,
          expiresAt,
          permissions: [...(await this.sessions.permissionsOf(actor.id, tx))].sort(),
        })
        .returning();
      await this.audit.record(tx, {
        actorType: 'operator',
        actorId: actor.id,
        action: 'api_key.create',
        entityType: 'api_key',
        entityId: created.id,
        before: null,
        after: auditView(created),
        ip: actor.ip,
      });
      return created;
    });
    return { ...view(row), key };
  }

  // The caller's own keys, newest first. Never another operator's.
  async list(actor: Actor): Promise<{ items: ApiKeyView[] }> {
    const rows = await this.db
      .select()
      .from(schema.apiKey)
      .where(eq(schema.apiKey.operatorId, actor.id))
      // Usable keys first, so churn of old revoked ones can never push a live key out of the list.
      .orderBy(
        sql`(${schema.apiKey.revokedAt} IS NULL AND ${schema.apiKey.expiresAt} > now()) DESC`,
        desc(schema.apiKey.createdAt),
        desc(schema.apiKey.id),
      )
      .limit(100);
    return { items: rows.map((r) => view(r)) };
  }

  // Own keys only; another operator's key (or an unknown id) is a 404 so ids cannot be probed.
  // Revoking a key that is already revoked is a no-op, not an error.
  async revoke(id: string, actor: Actor): Promise<void> {
    if (!UUID.test(id)) throw notFound();
    await withTransaction(this.db, async (tx) => {
      const [current] = await tx
        .select()
        .from(schema.apiKey)
        .where(and(eq(schema.apiKey.id, id), eq(schema.apiKey.operatorId, actor.id)))
        .for('update');
      if (!current) throw notFound();
      if (current.revokedAt) return;
      const [row] = await tx
        .update(schema.apiKey)
        .set({ revokedAt: sql`now()` })
        .where(eq(schema.apiKey.id, id))
        .returning();
      await this.audit.record(tx, {
        actorType: 'operator',
        actorId: actor.id,
        action: 'api_key.revoke',
        entityType: 'api_key',
        entityId: id,
        before: auditView(current),
        after: { ...auditView(row), revokedAt: row.revokedAt?.toISOString() ?? null },
        ip: actor.ip,
      });
    });
  }

  // null for anything that is not a live key of an active operator: unknown, revoked, expired, operator disabled.
  // The caller answers all of them with the same 401.
  async authenticate(key: string): Promise<AuthenticatedKey | null> {
    const hash = hashKey(key);
    const [row] = await this.db
      .select({
        keyId: schema.apiKey.id,
        operatorId: schema.apiKey.operatorId,
        scope: schema.apiKey.scope,
        issued: schema.apiKey.permissions,
        storedHash: schema.apiKey.keyHash,
        totpSecret: schema.operator.totpSecret,
      })
      .from(schema.apiKey)
      .innerJoin(schema.operator, eq(schema.operator.id, schema.apiKey.operatorId))
      .where(
        and(
          eq(schema.apiKey.keyHash, hash),
          isNull(schema.apiKey.revokedAt),
          gt(schema.apiKey.expiresAt, new Date()),
          // Allow-list on purpose, like sessions: a status added later is locked out until someone decides otherwise.
          eq(schema.operator.status, 'active'),
        ),
      )
      .limit(1);
    if (!row || row.storedHash.length !== hash.length || !timingSafeEqual(row.storedHash, hash)) return null;
    // Intersection of what the operator held when the key was made and what they hold NOW: a demotion narrows the key
    // at once, a promotion never widens it.
    const issued = new Set(row.issued);
    const now = await this.sessions.permissionsOf(row.operatorId);
    return {
      keyId: row.keyId,
      operatorId: row.operatorId,
      scope: row.scope as KeyScope[],
      totpSecret: row.totpSecret,
      permissions: new Set([...now].filter((p) => issued.has(p))),
    };
  }

  // False when the key is over its per-minute allowance.
  withinRateLimit(keyId: string): boolean {
    return this.limiter.hit(keyId);
  }

  // Called once a request has passed every check, before the route runs. A change leaves an audit row that names
  // the channel and the key (no hash, no key text); a read only moves last_used_at, at most once a minute.
  async recordUse(key: AuthenticatedKey, route: string, method: string, path: string, ip: string | undefined): Promise<void> {
    await this.db
      .update(schema.apiKey)
      .set({ lastUsedAt: sql`now()` })
      .where(
        and(
          eq(schema.apiKey.id, key.keyId),
          or(isNull(schema.apiKey.lastUsedAt), lt(schema.apiKey.lastUsedAt, sql`now() - interval '1 minute'`)),
        ),
      );
    if (method === 'GET' || method === 'HEAD') return;
    await withTransaction(this.db, (tx) =>
      this.audit.record(tx, {
        actorType: 'operator',
        actorId: key.operatorId,
        action: 'api_key.use',
        entityType: 'api_key',
        entityId: key.keyId,
        before: null,
        // path carries the ids the request names (no query string; a key is never accepted in a URL).
        after: { channel: 'mcp', apiKeyId: key.keyId, route, method, path },
        ip,
      }),
    );
  }
}
