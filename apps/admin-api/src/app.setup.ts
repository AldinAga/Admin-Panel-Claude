import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import { Logger } from '@nestjs/common';
import { cfConnectingIp } from './common/client-ip';
import { rejectionLine } from './common/errors';

// Same WARN line as AllExceptionsFilter's: these two errors never reach it.
const rejectionLogger = new Logger('BodyParser');

// 2 MB, stated explicitly rather than inherited from body-parser's 100 kB
// default: a manifest of 500 modules and 200 limit types is well over 100 kB
// and must still be accepted, while anything much larger is refused before it
// is parsed. The bank-import content cap is 512 KiB of raw bytes, which JSON
// escaping can double (quotes, newlines), so 1 MB would answer a legal file with 413. Installation requests are signed over their raw bytes, so the
// raw-body capture (enabled by `rawBody: true` when the app is created) is kept
// by registering the parser through Nest rather than with app.use().
export const JSON_BODY_LIMIT = '2mb';

// body-parser reports a too-large or unparseable body to the next error
// handler as an error with a `type`. It has to be answered HERE, right behind
// the parser: Nest's own external-exception mapping turns every SyntaxError
// into a BadRequestException that carries the parser's message (which can
// quote the start of the body, credentials included) and loses the `type`, so
// the global filter could only answer with a generic http_400. Same
// { code, message } shape as every other error, never echoing the body.
export function bodyParserErrorHandler(err: unknown, req: Request, res: Response, next: NextFunction): void {
  const type = (err as { type?: unknown } | null)?.type;
  if (type === 'entity.too.large') {
    rejectionLogger.warn(rejectionLine(req, 413, 'payload_too_large'));
    res.setHeader('Cache-Control', 'no-store');
    res.status(413).json({ code: 'payload_too_large', message: 'Zahtev je prevelik.' });
    return;
  }
  if (type === 'entity.parse.failed') {
    rejectionLogger.warn(rejectionLine(req, 400, 'invalid_json'));
    res.setHeader('Cache-Control', 'no-store');
    res.status(400).json({ code: 'invalid_json', message: 'Telo zahteva nije ispravan JSON.' });
    return;
  }
  next(err);
}

// Shared by main.ts and the e2e harness so the two cannot drift apart.
// trust proxy is only touched when asked for: Express's default (off) is the
// safe one, and enabling it lets the proxy's X-Forwarded-For choose req.ip.
export function configureApp(
  app: NestExpressApplication,
  trustProxy: false | number | string[] = false,
  trustCfConnectingIp = false,
): void {
  if (trustProxy !== false) app.set('trust proxy', trustProxy);
  if (trustCfConnectingIp) app.use(cfConnectingIp);
  app.useBodyParser('json', { limit: JSON_BODY_LIMIT });
  app.use(bodyParserErrorHandler);
}
