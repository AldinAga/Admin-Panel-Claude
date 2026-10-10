import { MIGRATION_LOCK_KEY } from './db/migrate';
import { KEY_ROTATION_LOCK } from './keys/keys.service';
import { FEED_LOCK } from './licenses/outbox';
import { BOOTSTRAP_LOCK_KEY } from './operators/bootstrap-owner';

// Advisory locks share one key space per database: two features using the same
// number would serialise each other (or deadlock) for no visible reason.
describe('advisory lock keys', () => {
  const keys = { MIGRATION_LOCK_KEY, BOOTSTRAP_LOCK_KEY, KEY_ROTATION_LOCK, FEED_LOCK };
  it('are pairwise distinct', () => {
    expect(Object.keys(keys)).toHaveLength(4);
    expect(new Set(Object.values(keys)).size).toBe(Object.keys(keys).length);
  });
});
