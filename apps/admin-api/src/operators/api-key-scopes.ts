// What an automation key may do on each operator route. ONE table, keyed by `Controller.handler`, so a reviewer
// reads every classification in one place. api-key-scopes.e2e-spec.ts walks every registered /admin/v1 route and
// fails when one is missing here: a new route cannot ship without somebody deciding what a key may do on it.
//
//   read          GET and HEAD. Changes nothing.
//   write         a change that is neither money, access, a licence nor a customer's entitlement.
//   sensitive     price or plan, subscription status/period/discount, product lease/grace (re-issues licences), release targets and channels,
//                 revoking an installation, activation and owner-invite codes, service tokens, signing keys,
//                 operators, outbox discard, and anything that books, reverses, voids, credits or sends money
//                 documents (invoices to SEF).
//   session_only  never reachable with a key: login, refresh, logout and the key routes themselves.
//
// A route that is missing here is refused to a key (fails closed) and fails the coverage test.
export const KEY_SCOPES = ['read', 'write', 'sensitive'] as const;
export type KeyScope = (typeof KEY_SCOPES)[number];
export type RouteClass = KeyScope | 'session_only';

export const ROUTE_SCOPES: Readonly<Record<string, RouteClass>> = {
  // Session and keys: a key can never mint, list or close keys, nor start or end a session.
  'AuthController.refresh': 'session_only',
  'AuthController.logout': 'session_only',
  'AuthController.me': 'read',
  'ApiKeysController.create': 'session_only',
  'ApiKeysController.list': 'session_only',
  'ApiKeysController.revoke': 'session_only',

  'AuditController.list': 'read',
  'DashboardController.summary': 'read',
  'DashboardController.trends': 'read',
  'DashboardController.backup': 'read',
  'FleetController.list': 'read',
  'FleetController.get': 'read',
  'FleetController.heartbeats': 'read',
  'FleetController.heartbeatsDaily': 'read',
  'FleetController.silentEvents': 'read',
  'CrashReportsAdminController.list': 'read',
  'CrashReportsAdminController.get': 'read',
  'CatalogueController.get': 'read',

  // PIB, legal name and SEF id are printed on invoices and sent to SEF; creating a client sets them too.
  'ClientsController.create': 'sensitive',
  'ClientsController.list': 'read',
  'ClientsController.get': 'read',
  'ClientsController.patch': 'sensitive',
  'ClientBillingController.summary': 'read',

  'ProductsController.create': 'write',
  'ProductsController.list': 'read',
  'ProductsController.get': 'read',
  // Lease, grace and expiry mode re-issue every licence of the product; archiving stops new grants.
  'ProductsController.patch': 'sensitive',

  // A plan carries the price and the modules.
  'PlansController.create': 'sensitive',
  'PlansController.list': 'read',
  'PlansController.get': 'read',
  'PlansController.patch': 'sensitive',

  // Status, period, plan and discount all live in one PATCH, so every subscription write is sensitive.
  'SubscriptionsController.create': 'sensitive',
  'SubscriptionsController.list': 'read',
  'SubscriptionsController.get': 'read',
  'SubscriptionsController.patch': 'sensitive',
  'SubscriptionsExtendController.extend': 'sensitive',
  'SubscriptionsReadController.list': 'read',
  'SubscriptionsReadController.get': 'read',
  // A read in POST clothing: it computes what a change would grant and stores nothing.
  'SubscriptionsReadController.preview': 'read',
  'OwnerInviteController.issue': 'sensitive',

  'InstallationsReadController.list': 'read',
  'InstallationsReadController.get': 'read',
  'InstallationsAdminController.create': 'sensitive',
  'InstallationsRevokeController.revoke': 'sensitive',
  // Release channel and targets decide which software version runs at the customer.
  'InstallationChannelController.setChannel': 'sensitive',

  'ReleasesAdminController.listReleases': 'read',
  'ReleasesAdminController.listTargets': 'read',
  'ReleasesAdminController.setTarget': 'sensitive',
  'ReleasesAdminController.clearTarget': 'sensitive',

  'KeysAdminController.list': 'read',
  'KeysAdminController.rotate': 'sensitive',
  'KeysAdminController.revoke': 'sensitive',

  'ServiceTokensController.list': 'read',
  'ServiceTokensController.create': 'sensitive',
  'ServiceTokensController.revoke': 'sensitive',

  'OperatorsController.list': 'read',
  'OperatorsController.get': 'read',
  'OperatorsController.create': 'sensitive',
  'OperatorsController.patch': 'sensitive',

  'OutboxController.list': 'read',
  'OutboxController.discard': 'sensitive',
  'AlertsTestController.test': 'write',

  'InvoicesController.list': 'read',
  'InvoicesController.get': 'read',
  'InvoicesController.create': 'sensitive',
  'InvoicesController.void': 'sensitive',
  // Re-submits the invoice to SEF and emails the customer (and can override the duplicate guard).
  'InvoiceDeliveryController.retry': 'sensitive',
  'CreditNotesController.list': 'read',
  'CreditNotesController.get': 'read',
  'CreditNotesController.create': 'sensitive',
  'PaymentsController.list': 'read',
  'PaymentsController.get': 'read',
  'PaymentsController.post': 'sensitive',
  'PaymentsController.allocate': 'sensitive',
  'PaymentsController.reverse': 'sensitive',
  'BankImportsController.list': 'read',
  'BankImportsController.create': 'write',
  'BankImportsController.lines': 'read',
  // An ignored line cannot be posted afterwards.
  'BankImportsController.ignore': 'sensitive',
  'BankLinePostingController.postLine': 'sensitive',
  'BankLinePostingController.postExact': 'sensitive',
};

// Non-GET routes that are nevertheless reads; the coverage test refuses any other non-GET marked 'read'.
export const READ_ONLY_POSTS: readonly string[] = ['SubscriptionsReadController.preview'];
