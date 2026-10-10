import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { DomainError } from '../common/errors';
import { ANY_SESSION_METADATA, FRESH_TOTP_METADATA, PERMISSION_METADATA } from './permissions';
import { SessionsService } from './sessions.service';
import { verifyTotp } from './totp';

export interface AuthenticatedOperator {
  id: string;
  sessionId: string;
  permissions: Set<string>;
}
export type OperatorRequest = Request & { operator?: AuthenticatedOperator };

const BEARER = /^Bearer ([A-Za-z0-9_-]{43})$/;

const sessionInvalid = () => new DomainError('session_invalid', 'Sesija nije važeća. Prijavite se ponovo.', 401);

// Applied per controller or route, not globally. Order of checks: session (401)
// -> permission (403) -> fresh TOTP (401), so an operator without the
// permission learns nothing about the second-factor requirement.
//
// Fails closed: a guarded route that declares neither @RequirePermission nor
// @AnySession is denied, so a forgotten decorator never opens a route.
@Injectable()
export class OperatorAuthGuard implements CanActivate {
  constructor(
    private readonly sessions: SessionsService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<OperatorRequest>();
    const handler = context.getHandler();

    const match = BEARER.exec(req.headers.authorization ?? '');
    if (!match) throw sessionInvalid();
    const session = await this.sessions.authenticate(match[1]);
    if (!session) throw sessionInvalid();

    // Metadata is read from the handler only: permissions are declared per route.
    const permission = this.reflector.get<string | undefined>(PERMISSION_METADATA, handler);
    const anySession = this.reflector.get<boolean | undefined>(ANY_SESSION_METADATA, handler) === true;
    if (permission !== undefined) {
      if (!session.permissions.has(permission)) {
        throw new DomainError('forbidden', 'Nemate dozvolu za ovu radnju.', 403);
      }
    } else if (!anySession) {
      throw new DomainError('forbidden', 'Nemate dozvolu za ovu radnju.', 403);
    }

    if (this.reflector.get<boolean | undefined>(FRESH_TOTP_METADATA, handler) === true) {
      // A code is single-use: its step is claimed in the database, so the
      // same code (also one already used to log in) is refused the second time.
      const code = req.headers['x-totp'];
      const step = typeof code === 'string' && session.totpSecret ? verifyTotp(session.totpSecret, code) : null;
      if (step === null || !(await this.sessions.consumeTotpStep(session.operatorId, step))) {
        throw new DomainError('totp_required', 'Potreban je važeći TOTP kod (zaglavlje X-TOTP).', 401);
      }
    }

    req.operator = { id: session.operatorId, sessionId: session.sessionId, permissions: session.permissions };
    return true;
  }
}
