// A single regex covers both unit specs (src/*.spec.ts) and e2e specs
// (test/*.e2e-spec.ts); testMatch globs misbehave on Windows with relative roots.
module.exports = {
  rootDir: '.',
  testRegex: '(src|test)/.*(\\.spec|\\.e2e-spec)\\.ts$',
  moduleFileExtensions: ['js', 'json', 'ts'],
  transform: { '^.+\\.ts$': 'ts-jest' },
  testEnvironment: 'node',
  coverageDirectory: '../../coverage',
};
