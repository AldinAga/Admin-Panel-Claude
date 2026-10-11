// Same shape as admin-api's config; DB specs share one Postgres database, so
// workers must not run in parallel.
module.exports = {
  rootDir: '.',
  testRegex: 'src/.*\.spec\.ts$',
  moduleFileExtensions: ['js', 'json', 'ts'],
  transform: { '^.+\.ts$': 'ts-jest' },
  testEnvironment: 'node',
  maxWorkers: 1,
};
