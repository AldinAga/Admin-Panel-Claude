import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { DomainError } from '../common/errors';
import { ROUTE_SCOPES } from './api-key-scopes';
import { API_KEY_BEARER, ApiKeysService } from './api-keys.service';
import { ANY_SESSION_METADATA, FRESH_TOTP_METADATA, PERMISSION_METADATA } from './permissions';
import { SessionsService } from './sessions.service';

export interface AuthenticatedOperator {
  id: string;
  // '' when the caller used an automation key: there is no session to refresh or end (those routes refuse keys).
  sessionId: string;
  // Set when the caller used an automation key.
  apiKeyId?: string;
  permissions: Set<string>;
}
export type OperatorRequest = Request & { operator?: AuthenticatedOperator };

const BEARER = /^Bearer ([A-Za-z0-9_-]{43})$/;

const sessionInvalid = () => new DomainError('session_invalid', 'Sesija nije važeća. Prijavite se ponovo.', 401);
const keyInvalid = () => new DomainError('api_key_invalid', 'Ključ nije važeći.', 401);
const forbidden = () => new DomainError('forbidden', 'Nemate dozvolu za ovu radnju.', 403);
const totpRequired = () => new DomainError('totp_required', 'Potreban je važeći TOTP kod (zaglavlje X-TOTP).', 401);

// Applied per controller or route, not globally. Order of checks: session or key (401)
// -> permission (403) -> fresh TOTP (401), so an operator without the
// permission learns nothing about the second-factor requirement. A key adds
// two refusals between the first two: its scope for the route (403) and its rate limit (429).
//
// Fails closed: a guarded route that declares neither @RequirePermission nor
// @AnySession is denied, so a forgotten decorator never opens a route. A key is
// likewise denied on a route that api-key-scopes.ts does not list.
@Injectable()
export class OperatorAuthGuard implements CanActivate {
  constructor(
    private readonly sessions: SessionsService,
    private readonly reflector: Reflector,
    private readonly apiKeys: ApiKeysService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<OperatorRequest>();
    const handler = context.getHandler();

    const header = req.headers.authorization ?? '';
    const keyMatch = API_KEY_BEARER.exec(header);
    const match = keyMatch ? null : BEARER.exec(header);
    if (!keyMatch && !match) throw sessionInvalid();

    const key = keyMatch ? await this.apiKeys.authenticate(keyMatch[1]) : null;
    const session = match ? await this.sessions.authenticate(match[1]) : null;
    if (keyMatch && !key) throw keyInvalid();
    if (match && !session) throw sessionInvalid();
    const who = (key ?? session)!;

    // Metadata is read from the handler only: permissions are declared per route.
    const permission = this.reflector.get<string | undefined>(PERMISSION_METADATA, handler);
    const anySession = this.reflector.get<boolean | undefined>(ANY_SESSION_METADATA, handler) === true;

    const route = `${context.getClass().name}.${handler.name}`;
    if (key) {
      // Counted before the classification, so a key hammering refused routes is throttled too.
      if (!this.apiKeys.withinRateLimit(key.keyId)) {
        throw new DomainError('rate_limited', 'Previše zahteva za ovaj ključ. Pokušajte ponovo za minut.', 429);
      }
      const scope = ROUTE_SCOPES[route];
      // session_only and unlisted routes never open to a key, whatever its scope.
      if (scope === undefined || scope === 'session_only') {
        throw new DomainError('api_key_not_allowed', 'Ova ruta nije dostupna ključu. Prijavite se sesijom.', 403);
      }
      if (!key.scope.includes(scope)) {
        throw new DomainError('scope_insufficient', `Ključ nema opseg "${scope}" potreban za ovu radnju.`, 403);
      }
    }

    if (permission !== undefined) {
      if (!who.permissions.has(permission)) throw forbidden();
    } else if (!anySession) {
      throw forbidden();
    }

    if (this.reflector.get<boolean | undefined>(FRESH_TOTP_METADATA, handler) === true) {
      // A code is single-use: its step is claimed in the database, so the
      // same code (also one already used to log in) is refused the second time.
      // A key meets the same rule: the operator it acts for supplies the code.
      // Misses of a session lock the operator; misses of a key revoke that key (and lock nobody).
      const header = req.headers['x-totp'];
      const ok = key
        ? await this.sessions.checkKeyTotp(key.keyId, key.operatorId, who.totpSecret, header, req.ip)
        : await this.sessions.checkFreshTotp(session!.operatorId, who.totpSecret, header, req.ip);
      if (!ok) throw totpRequired();
    }

    if (key) await this.apiKeys.recordUse(key, route, req.method, req.originalUrl.split('?')[0].slice(0, 200), req.ip);

    req.operator = key
      ? { id: key.operatorId, sessionId: '', apiKeyId: key.keyId, permissions: key.permissions }
      : { id: session!.operatorId, sessionId: session!.sessionId, permissions: session!.permissions };
    return true;
  }
}
