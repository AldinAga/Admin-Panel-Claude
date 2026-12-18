import { logLevels } from './log-levels';

describe('logLevels', () => {
  it('defaults to info when unset or empty', () => {
    expect(logLevels({})).toEqual(['log', 'warn', 'error']);
    expect(logLevels({ LOG_LEVEL: '  ' })).toEqual(['log', 'warn', 'error']);
  });

  it('maps every accepted value, ignoring case and spaces', () => {
    expect(logLevels({ LOG_LEVEL: 'info' })).toEqual(['log', 'warn', 'error']);
    expect(logLevels({ LOG_LEVEL: ' DEBUG ' })).toEqual(['debug', 'log', 'warn', 'error']);
    expect(logLevels({ LOG_LEVEL: 'warn' })).toEqual(['warn', 'error']);
    expect(logLevels({ LOG_LEVEL: 'error' })).toEqual(['error']);
  });

  it('keeps debug out unless asked for', () => {
    expect(logLevels({})).not.toContain('debug');
    expect(logLevels({ LOG_LEVEL: 'info' })).not.toContain('debug');
  });

  it('rejects an unknown value, including object prototype keys', () => {
    expect(() => logLevels({ LOG_LEVEL: 'verbose' })).toThrow('LOG_LEVEL must be one of debug, info, warn, error, got "verbose"');
    expect(() => logLevels({ LOG_LEVEL: 'constructor' })).toThrow('LOG_LEVEL');
  });
});
