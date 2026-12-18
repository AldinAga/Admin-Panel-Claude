import type { LogLevel } from '@nestjs/common';

const LEVELS: Record<string, LogLevel[]> = {
  debug: ['debug', 'log', 'warn', 'error'],
  info: ['log', 'warn', 'error'],
  warn: ['warn', 'error'],
  error: ['error'],
};

// Nest logs every level (including debug) unless told otherwise, so the API and
// the worker both pass this to Nest. Unset or empty means info; an unknown value
// stops the start, like the other environment settings, instead of silently
// logging more or less than the operator meant.
export function logLevels(env: NodeJS.ProcessEnv): LogLevel[] {
  const raw = env.LOG_LEVEL?.trim().toLowerCase();
  if (raw === undefined || raw === '') return LEVELS.info;
  const levels = Object.prototype.hasOwnProperty.call(LEVELS, raw) ? LEVELS[raw] : undefined;
  if (!levels) {
    throw new Error(`Environment variable LOG_LEVEL must be one of debug, info, warn, error, got "${env.LOG_LEVEL}"`);
  }
  return levels;
}
