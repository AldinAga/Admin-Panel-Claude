import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Response } from 'express';

// Business-rule failures carry a machine-readable English `code` and a Serbian
// `message`; clients branch on the code and show the message.
export class DomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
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
      res.status(error.status).json({ code: error.code, message: error.message });
      return;
    }
    if (error instanceof HttpException) {
      const status = error.getStatus();
      if (status >= 500) {
        // A 5xx HttpException's message is as unvetted as a raw Error's.
        this.logger.error(error.stack ?? error.message);
        res.status(status).json({ code: 'internal_error', message: INTERNAL_ERROR_MESSAGE });
        return;
      }
      res.status(status).json({ code: `http_${status}`, message: error.message });
      return;
    }
    this.logger.error(
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
    res.status(500).json({ code: 'internal_error', message: INTERNAL_ERROR_MESSAGE });
  }
}

// An archived product or client keeps its history and stays readable but takes
// no new grants: plans, subscriptions, installations and manifests would
// otherwise keep accumulating against something the operator retired.
export const productArchived = () =>
  new DomainError('product_archived', 'Proizvod je arhiviran i ne prihvata nove planove, pretplate, instalacije ni manifeste.', 409);
export const clientArchived = () =>
  new DomainError('client_archived', 'Klijent je arhiviran i ne prihvata nove pretplate.', 409);
