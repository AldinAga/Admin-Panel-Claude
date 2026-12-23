// The one place that says which alert provider an environment selects. alert-config.ts (the app) and
// production-gate.ts (the start gate) both read it, so the two cannot disagree about the default.
// Unset means noop; anything else is returned as written, and alert-config.ts rejects what it does not know.
export const DEFAULT_ALERT_PROVIDER = 'noop';

export const effectiveAlertProvider = (env: NodeJS.ProcessEnv): string => env.ALERT_PROVIDER ?? DEFAULT_ALERT_PROVIDER;
