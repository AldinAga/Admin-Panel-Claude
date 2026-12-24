// Plain numbers only, NO imports. The worker (alerts) reads these too, and its production
// image has no @nestjs/throttler; worker-imports.spec.ts keeps it that way.
export const LOGIN_IP_LIMIT = 5;
export const LOGIN_IP_TTL_MS = 60_000;
export const LOGIN_EMAIL_LIMIT = 10;
export const LOGIN_EMAIL_TTL_MS = 15 * 60_000;
export const ACTIVATION_IP_LIMIT = 10;
export const ACTIVATION_IP_TTL_MS = 60_000;
