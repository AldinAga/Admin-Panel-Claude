import { Module } from '@nestjs/common';
import { BillingConfig, parseBillingConfig } from '../config';
import { OperatorsModule } from '../operators/operators.module';
import { BankImportsController } from './bank-imports.controller';
import { BankImportsService } from './bank-imports.service';
import { BankLinePostingController } from './bank-line-posting.controller';
import { BILLING_CONFIG, BILLING_PROVIDERS } from './billing-tokens';
import { ClientBillingController } from './client-billing.controller';
import { CreditNotesController } from './credit-notes.controller';
import { CreditNotesService } from './credit-notes.service';
import { InvoiceDeliveryController } from './invoice-delivery.controller';
import { InvoicesController } from './invoices.controller';
import { InvoicesService } from './invoices.service';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { providersFrom } from './providers/providers';

export { BILLING_CONFIG, BILLING_PROVIDERS };

@Module({
  imports: [OperatorsModule],
  controllers: [
    InvoicesController,
    CreditNotesController,
    InvoiceDeliveryController,
    PaymentsController,
    BankImportsController,
    BankLinePostingController,
    ClientBillingController,
  ],
  providers: [
    InvoicesService,
    CreditNotesService,
    PaymentsService,
    BankImportsService,
    // Services read billing settings only through this token, never from process.env,
    // so a test can run with no seller or with VAT 0 (createTestApp option `billing`).
    { provide: BILLING_CONFIG, useFactory: () => parseBillingConfig(process.env) },
    { provide: BILLING_PROVIDERS, useFactory: (c: BillingConfig) => providersFrom(c), inject: [BILLING_CONFIG] },
  ],
  exports: [BILLING_CONFIG, BILLING_PROVIDERS],
})
export class BillingModule {}
