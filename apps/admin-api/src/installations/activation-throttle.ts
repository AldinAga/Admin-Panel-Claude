import { Injectable } from '@nestjs/common';
import { NamedThrottlerGuard, THROTTLER } from '../common/rate-limit';

// Used only on POST /v1/installations/activate. Counts per client IP (the
// default tracker); same caveat as the login throttle about trust proxy.
@Injectable()
export class ActivationThrottlerGuard extends NamedThrottlerGuard {
  protected readonly throttlerNames = [THROTTLER.activation];
  protected readonly message = 'Previše pokušaja aktivacije. Pokušajte ponovo za minut.';
}
