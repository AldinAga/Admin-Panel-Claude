import { Injectable } from '@nestjs/common';
import type { InstallationRow } from '../installation-api/installation-auth.guard';
import type { TargetView } from './releases.service';

// The one place that decides which release an installation is offered (D5, D17).
// The heartbeat response and GET /v1/releases/target both call it.
@Injectable()
export class TargetResolver {
  async resolve(_installation: InstallationRow): Promise<TargetView | null> {
    return null; // shortcut: no release tables are read yet; Task 4 replaces this body
  }
}
