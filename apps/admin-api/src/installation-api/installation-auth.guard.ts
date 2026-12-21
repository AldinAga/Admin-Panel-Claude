import { CanActivate, ExecutionContext, Inject, Injectable, Logger, RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { eq } from 'drizzle-orm';
import { DomainError } from '../common/errors';
import { UUID } from '../common/validation';
import { DB, Db } from '../db/database.module';
import * as schema from '../db/schema';
import {
  HEADER_INSTALLATION_ID,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  MAX_CLOCK_SKEW_MS,
  NONCE_PATTERN,
  TIMESTAMP_PATTERN,
  verifyRequestSignature,
} from '@platform/licensing';

export type InstallationRow = typeof schema.installation.$inferSelect;

export interface InstallationRequest extends RawBodyRequest<Request> {
  installation?: InstallationRow;
}

const logger = new Logger('InstallationAuth');

// One body for every authentication failure: which check failed is logged, not
// told, so a forger cannot probe the checks one by one.
const unauthenticated = () =>
  new DomainError('request_unauthenticated', 'Zahtev nije potpisan ispravno ili je istekao.', 401);

const revoked = () => new DomainError('installation_revoked', 'Instalacija je opozvana.', 403);

function header(req: Request, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === 'string' && v !== '' ? v : undefined;
}

// Authenticates a request by the installation's Ed25519 signature over the
// canonical request string (see request-signature.ts and
// docs/installation-api.md).
//
// Order matters:
//  1. parse headers, load the installation, require status allow-list
//  2. timestamp window
//  3. signature over the RAW body bytes
//  4. only then record the nonce, so a request that proves nothing cannot fill
//     the nonce table. The INSERT ... ON CONFLICT DO NOTHING is the claim: the
//     request that inserts the row owns the nonce, a replay gets no row back.
// A revoked installation still has to prove who it is before it is told 403,
// otherwise anyone could ask which installation ids are revoked.
@Injectable()
export class InstallationAuthGuard implements CanActivate {
  constructor(@Inject(DB) private readonly db: Db) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<InstallationRequest>();
    const fail = (reason: string, installationId?: string): never => {
      logger.warn(`Rejected ${req.method} ${req.path}${installationId ? ` for installation ${installationId}` : ''}: ${reason}`);
      throw unauthenticated();
    };

    const installationId = header(req, HEADER_INSTALLATION_ID);
    const timestamp = header(req, HEADER_TIMESTAMP);
    const nonce = header(req, HEADER_NONCE);
    const signature = header(req, HEADER_SIGNATURE);
    if (!installationId || !timestamp || !nonce || !signature) return fail('missing header');
    if (!UUID.test(installationId)) return fail('installation id is not a UUID');
    if (!TIMESTAMP_PATTERN.test(timestamp)) return fail('malformed timestamp', installationId);
    if (!NONCE_PATTERN.test(nonce)) return fail('malformed nonce', installationId);

    const [installation] = await this.db.select().from(schema.installation).where(eq(schema.installation.id, installationId));
    if (!installation) return fail('unknown installation', installationId);
    // Allow-list: only `active` passes. `revoked` is told apart below (after
    // the signature); anything else, pending included, is simply unknown.
    if (installation.status !== 'active' && installation.status !== 'revoked') return fail(`status ${installation.status}`, installationId);
    if (!installation.publicKey) return fail('installation has no public key', installationId);

    const sentAt = Date.parse(timestamp);
    if (Number.isNaN(sentAt)) return fail('unparseable timestamp', installationId);
    if (Math.abs(Date.now() - sentAt) > MAX_CLOCK_SKEW_MS) return fail('timestamp outside the window', installationId);

    const valid = verifyRequestSignature({
      publicKey: installation.publicKey,
      method: req.method,
      // As received, query string included; req.url would be relative to a
      // mount point, originalUrl never is.
      pathWithQuery: req.originalUrl,
      // Absent when there was no body to parse: the empty body.
      body: req.rawBody ?? Buffer.alloc(0),
      headers: { [HEADER_TIMESTAMP]: timestamp, [HEADER_NONCE]: nonce, [HEADER_SIGNATURE]: signature },
    });
    if (!valid) return fail('bad signature', installationId);

    // Decision F4 (21.12.2026): 403 is for a revoked installation only; a suspended, cancelled or
    // expired subscription still gets 200 and carries its status in the licence.
    if (installation.status === 'revoked') throw revoked();

    const claimed = await this.db
      .insert(schema.requestNonce)
      .values({ installationId, nonce })
      .onConflictDoNothing()
      .returning({ nonce: schema.requestNonce.nonce });
    if (claimed.length === 0) return fail('replayed nonce', installationId);

    req.installation = installation;
    return true;
  }
}
