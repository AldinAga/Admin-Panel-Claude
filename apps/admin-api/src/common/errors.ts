import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';

// Business-rule failures carry a machine-readable English `code` and a Serbian
// `message`; clients branch on the code and show the message.
export class DomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    // Seconds until the caller may try again; sent as the Retry-After header and as retryAfterSeconds in the body.
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

export const INTERNAL_ERROR_MESSAGE = 'Došlo je do neočekivane greške. Pokušajte ponovo.';

// Every error leaves the API in one shape, { code, message }, so clients never
// have to parse Nest's default bodies. Unexpected errors are logged in full
// server-side but the body never carries their text: an internal message can
// leak SQL, paths or secrets.
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(error: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    // A route may set a cache header before failing; an error must never be cached.
    res.setHeader('Cache-Control', 'no-store');

    if (error instanceof DomainError) {
      if (error.status < 500) this.logRejection(host, error.status, error.code);
      if (error.retryAfterSeconds !== undefined) {
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
        res.status(error.status).json({ code: error.code, message: error.message, retryAfterSeconds: error.retryAfterSeconds });
        return;
      }
      res.status(error.status).json({ code: error.code, message: error.message });
      return;
    }
    if (error instanceof HttpException) {
      const status = error.getStatus();
      if (status >= 500) {
        // A 5xx HttpException's message is as unvetted as a raw Error's.
        this.logger.error(safeErrorText(error));
        res.status(status).json({ code: 'internal_error', message: INTERNAL_ERROR_MESSAGE });
        return;
      }
      // An unknown route is scanner noise; a DomainError 404 (client_not_found) is still logged above.
      if (status !== 404) this.logRejection(host, status, `http_${status}`);
      res.status(status).json({ code: `http_${status}`, message: error.message });
      return;
    }
    this.logger.error(safeErrorText(error));
    res.status(500).json({ code: 'internal_error', message: INTERNAL_ERROR_MESSAGE });
  }

  // One WARN line so an operator can see why a caller was refused: method, path
  // without the query string, status and code. Never the Authorization header,
  // the body or the message text (they can carry tokens, activation codes, emails).
  private logRejection(host: ArgumentsHost, status: number, code: string): void {
    const req = host.switchToHttp().getRequest<Request>();
    this.logger.warn(rejectionLine(req, status, code));
  }
}

// The path is cut at 200 characters: an anonymous 401/429 can carry a path of up to 16 KB
// and would push real entries out of the log.
export const rejectionLine = (req: Pick<Request, 'method' | 'originalUrl'>, status: number, code: string): string =>
  `${req.method} ${req.originalUrl.split('?')[0].slice(0, 200)} ${status} ${code}`;

// An archived product or client keeps its history and stays readable but takes
// no new grants: plans, subscriptions, installations and manifests would
// otherwise keep accumulating against something the operator retired.
export const productArchived = () =>
  new DomainError('product_archived', 'Proizvod je arhiviran i ne prihvata nove planove, pretplate, instalacije ni manifeste.', 409);
export const clientArchived = () =>
  new DomainError('client_archived', 'Klijent je arhiviran i ne prihvata nove pretplate.', 409);

// ---- Logging without statement parameters (final-review minor 8) -----------
// drizzle wraps a driver failure in an error whose message is "Failed query:
// <sql>\nparams: <values>": the values of the statement (emails, names, code
// hashes) would go to the log and, in the worker, into outbox_event.last_error.
// A database failure is therefore described by its SQLSTATE, message and
// constraint name only. (pg's DETAIL line repeats the offending value, so it
// is left out too.)

const SQLSTATE = /^[0-9A-Z]{5}$/;

interface DriverError {
  code: string;
  message: string;
  constraint?: string;
}

function driverErrorOf(err: unknown): DriverError | undefined {
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && typeof cur === 'object' && cur !== null; depth++) {
    const e = cur as { code?: unknown; message?: unknown; constraint?: unknown; severity?: unknown; cause?: unknown };
    // A pg error: SQLSTATE code plus a severity that DomainError and Node errors lack.
    if (typeof e.code === 'string' && SQLSTATE.test(e.code) && typeof e.severity === 'string') {
      return {
        code: e.code,
        message: typeof e.message === 'string' ? e.message : '',
        constraint: typeof e.constraint === 'string' ? e.constraint : undefined,
      };
    }
    cur = e.cause;
  }
  return undefined;
}

const PARAMS_MARK = '\nparams:';

// One line, safe for logs and for outbox_event.last_error.
export function safeErrorMessage(err: unknown): string {
  const driver = driverErrorOf(err);
  if (driver) {
    return `${driver.code}: ${driver.message}${driver.constraint ? ` (constraint ${driver.constraint})` : ''}`;
  }
  if (!(err instanceof Error)) return String(err);
  const cut = err.message.indexOf(PARAMS_MARK);
  const text = cut >= 0 ? err.message.slice(0, cut) : err.message;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? `${code}: ${text}` : text;
}

// With a stack for errors that are not database failures.
export function safeErrorText(err: unknown): string {
  if (driverErrorOf(err) || (err instanceof Error && err.message.includes(PARAMS_MARK))) {
    return safeErrorMessage(err);
  }
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}
