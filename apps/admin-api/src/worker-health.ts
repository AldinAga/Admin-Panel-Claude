// Kept apart from health.controller.ts: the worker imports these through the alert code, and that controller pulls in
// the HTTP rate limiter (@nestjs/throttler), which the worker image does not install (worker-imports.spec.ts).
// The worker beats once a minute (jobs/worker-heartbeat.ts); three missed beats is stale.
export const WORKER_BEAT_INTERVAL_S = 60;
export const WORKER_STALE_AFTER_S = 3 * WORKER_BEAT_INTERVAL_S;
