import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { DomainError } from '../common/errors';

// Used only on POST /v1/installations/activate. Counts per client IP (the
// default tracker); same caveat as the login throttle about trust proxy.
@Injectable()
export class ActivationThrottlerGuard extends ThrottlerGuard {
  protected async throwThrottlingException(_context: ExecutionContext): Promise<void> {
    throw new DomainError('rate_limited', 'Previše pokušaja aktivacije. Pokušajte ponovo za minut.', 429);
  }
}
