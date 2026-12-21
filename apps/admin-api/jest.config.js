// A single regex covers both unit specs (src/*.spec.ts) and e2e specs
// (test/*.e2e-spec.ts); testMatch globs misbehave on Windows with relative roots.
module.exports = {
  rootDir: '.',
  testRegex: '(src|test)/.*(\\.spec|\\.e2e-spec)\\.ts$',
  moduleFileExtensions: ['js', 'json', 'ts'],
  transform: { '^.+\\.ts$': 'ts-jest' },
  testEnvironment: 'node',
  setupFiles: ['<rootDir>/jest.setup.js'],
  // DB specs share one Postgres database; parallel workers would truncate
  // each other's rows.
  maxWorkers: 1,
  // Also the hook timeout. createTestApp() in beforeAll migrates, boots the
  // whole AppModule and truncates every table; on a slow runner under load
  // that passed Jest's 5 s default and failed all 13 tests of a suite that
  // passes in 8.7 s on its own.
  testTimeout: 30_000,
  coverageDirectory: '../../coverage',
};
