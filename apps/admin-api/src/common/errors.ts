import { ArgumentsHost, Catch, ExceptionFilter } from '@nestjs/common';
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

// Only DomainError is mapped here. Everything else (including Nest's own
// HttpExceptions) keeps Nest's default handling so a framework 404 or a
// validation failure is never relabelled as something it is not.
@Catch(DomainError)
export class DomainErrorFilter implements ExceptionFilter {
  catch(error: DomainError, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    res.status(error.status).json({ code: error.code, message: error.message });
  }
}
