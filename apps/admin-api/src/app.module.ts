import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AuditModule } from './audit/audit.module';
import { AllExceptionsFilter } from './common/errors';
import { DatabaseModule } from './db/database.module';
import { AlertsHealthController, HealthController } from './health.controller';
import { KeysThrottlerGuard } from './common/rate-limit';
import { ClientsModule } from './clients/clients.module';
import { PlansModule } from './plans/plans.module';
import { SubscriptionsModule } from './subscriptions/subscriptions.module';
import { OperatorsModule } from './operators/operators.module';
import { ProductsModule } from './products/products.module';
import { KeysModule } from './keys/keys.module';
import { InstallationsModule } from './installations/installations.module';
import { InstallationApiModule } from './installation-api/installation-api.module';
import { HostedApiModule } from './hosted-api/hosted-api.module';
import { DashboardModule } from './dashboard/dashboard.controller';
import { OutboxModule } from './outbox/outbox.module';
import { ServiceTokensModule } from './service-tokens/service-tokens.module';
import { FleetModule } from './fleet/fleet.module';
import { ReleasesModule } from './releases/releases.module';
import { CrashReportsModule } from './crash-reports/crash-reports.module';
import { BillingModule } from './billing/billing.module';
import { AlertsModule } from './alerts/alerts-run';
import { AlertsTestModule } from './alerts/alerts-test';

@Module({
  imports: [DatabaseModule, OperatorsModule, AuditModule, ClientsModule, ProductsModule, PlansModule, SubscriptionsModule, ServiceTokensModule, KeysModule, InstallationsModule, InstallationApiModule, HostedApiModule, OutboxModule, DashboardModule, FleetModule, ReleasesModule, CrashReportsModule, BillingModule, AlertsModule, AlertsTestModule],
  controllers: [HealthController, AlertsHealthController],
  // Registered via APP_FILTER so every app built from AppModule (main and
  // tests) maps errors the same way without remembering to wire it.
  providers: [{ provide: APP_FILTER, useClass: AllExceptionsFilter }, KeysThrottlerGuard],
})
export class AppModule {}
