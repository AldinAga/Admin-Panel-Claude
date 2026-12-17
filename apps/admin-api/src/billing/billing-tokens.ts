// Injection tokens of the billing module, in their own file so services can import them without a cycle through the module.
export const BILLING_CONFIG = Symbol('BILLING_CONFIG');
export const BILLING_PROVIDERS = Symbol('BILLING_PROVIDERS');
