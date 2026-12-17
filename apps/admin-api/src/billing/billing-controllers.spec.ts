import 'reflect-metadata';
import { OperatorAuthGuard } from '../operators/operator-auth.guard';
import { routesMissingPermission, routesWithoutGuard } from '../operators/permissions';
import { BankImportsController } from './bank-imports.controller';
import { BankLinePostingController } from './bank-line-posting.controller';
import { ClientBillingController } from './client-billing.controller';
import { CreditNotesController } from './credit-notes.controller';
import { InvoiceDeliveryController } from './invoice-delivery.controller';
import { InvoicesController } from './invoices.controller';
import { PaymentsController } from './payments.controller';

const CONTROLLERS = [BankImportsController, BankLinePostingController, ClientBillingController, CreditNotesController, InvoiceDeliveryController, InvoicesController, PaymentsController];

describe('billing controllers metadata', () => {
  it.each(CONTROLLERS.map((c) => [c.name, c] as const))('%s has the operator guard and a permission on every route', (_name, controller) => {
    const routes = Object.getOwnPropertyNames(controller.prototype).filter((n) => n !== 'constructor');
    expect(routes.length).toBeGreaterThanOrEqual(1); // a controller with no routes would pass vacuously
    expect(routesWithoutGuard(controller, OperatorAuthGuard)).toEqual([]);
    expect(routesMissingPermission(controller)).toEqual([]);
  });
});
