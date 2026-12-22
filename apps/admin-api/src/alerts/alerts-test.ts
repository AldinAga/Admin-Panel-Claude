import { Controller, HttpCode, Inject, Injectable, Module, Post, Req, UseGuards } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import { DB, Db, DatabaseModule, withTransaction } from '../db/database.module';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { OperatorsModule } from '../operators/operators.module';
import { RequirePermission } from '../operators/permissions';
import { createAlertChannel, parseAlertConfig } from './alert-config';
import { AlertChannel, AlertDeliveryError } from './telegram';

export const ALERT_CHANNEL = 'ALERT_CHANNEL';
export const alertChannelFromEnv = (env: NodeJS.ProcessEnv): AlertChannel => createAlertChannel(parseAlertConfig(env));
// Per process, like the other in-memory limits (one API replica only).
export const TEST_ALERT_COOLDOWN_MS = 60_000;

export interface TestAlertResult {
  sent: boolean;
  provider: 'telegram' | 'noop';
  message: string;
}

// The text holds a time and nothing else: no token, no chat id, no installation or client data.
export const testAlertText = (at: Date) => `Probni alarm Centralni admin ${at.toISOString()}`;

@Injectable()
export class AlertsTestService {
  private lastAt = 0;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(ALERT_CHANNEL) private readonly channel: AlertChannel,
    private readonly audit: AuditService,
  ) {}

  // Test hook: forget the last call so the next one is not limited.
  clearCooldown(): void {
    this.lastAt = 0;
  }

  async send(actor: { id: string; ip?: string }): Promise<TestAlertResult> {
    const now = Date.now();
    if (now - this.lastAt < TEST_ALERT_COOLDOWN_MS) {
      throw new DomainError('rate_limited', 'Probni alarm se može poslati najviše jednom u minutu.', 429);
    }
    // Taken before the send, so two calls in a row cannot both pass while the first is waiting on Telegram.
    this.lastAt = now;

    const provider = this.channel.enabled ? 'telegram' : 'noop';
    let result: TestAlertResult;
    let code: string | null = null;
    if (!this.channel.enabled) {
      code = 'channel_not_configured';
      result = { sent: false, provider, message: 'Provajder upozorenja je noop (ALERT_PROVIDER). Probni alarm NIJE poslat.' };
    } else {
      try {
        await this.channel.send(testAlertText(new Date(now)));
        result = { sent: true, provider, message: 'Probni alarm je poslat. Proverite Telegram.' };
      } catch (err) {
        // Only the code leaves: the text of a transport error can quote the request URL, which holds the token.
        code = err instanceof AlertDeliveryError ? err.code : 'unknown_error';
        result = { sent: false, provider, message: `Probni alarm NIJE poslat (${code}).` };
      }
    }

    await withTransaction(this.db, (tx) =>
      this.audit.record(tx, {
        actorType: 'operator',
        actorId: actor.id,
        action: 'alerts.test',
        entityType: 'alert_channel',
        entityId: provider,
        before: null,
        after: { sent: result.sent, provider, code },
        ip: actor.ip,
      }),
    );
    return result;
  }
}

// Owner only (outbox.manage, the same permission as the other alarm-side operator tool).
@Controller('admin/v1/alerts')
@UseGuards(OperatorAuthGuard)
export class AlertsTestController {
  constructor(private readonly service: AlertsTestService) {}

  @Post('test')
  @HttpCode(200)
  @RequirePermission('outbox.manage')
  test(@Req() req: OperatorRequest) {
    return this.service.send({ id: req.operator!.id, ip: req.ip });
  }
}

@Module({
  imports: [DatabaseModule, OperatorsModule],
  controllers: [AlertsTestController],
  providers: [AlertsTestService, { provide: ALERT_CHANNEL, useFactory: () => alertChannelFromEnv(process.env) }],
})
export class AlertsTestModule {}
