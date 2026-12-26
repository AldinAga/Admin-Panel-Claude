# Runbook: signing-key rotation (production)

Owner only. Rotating needs the owner role (`key.rotate`) and a fresh TOTP code from Google Authenticator. Nobody else does it.
Routine: once a year. Out of routine: when a key may have leaked. This is a procedure; running it is a separate decision.

Checklist:

1. Backup verified in the last 26 hours, taken after the previous rotation (so every `.pem` is in it).
2. Worker running, outbox has no stuck events, no deploy or restore in progress.
3. Rotate (UI or API), with a TOTP code that is not the one used to log in.
4. Check: `GET /v1/keys` shows the new key open-ended, the old key with `active_until`.
5. Run the backup again at once. If the old key leaked: revoke it (section 3) and re-pin gateways.

Sources: `apps/admin-api/src/keys/keys.service.ts`, `keys.controller.ts`, `apps/admin-web/app/(dashboard)/keys/page.tsx`,
[installation-api.md](../installation-api.md), [signed-license-check.md](../contracts/signed-license-check.md),
[backup-restore.md](../backup-restore.md) (Serbian), [production-deploy-plan.md](../production-deploy-plan.md) section 8 (Serbian).
Anything not confirmed from code is marked **unverified**.

## 1. Rotate or revoke

| Situation | Action | What changes |
| --- | --- | --- |
| Yearly, no incident | Rotate | New key signs from now. Old key becomes `retiring` and stays trusted until `retire_after`. Existing licences keep verifying. |
| Current key may have leaked | Rotate, then revoke the old key (section 3) | Leaked key leaves the published set at once. Licences it signed stop verifying and are re-issued with the new key. |
| An already-retired-out key may have leaked | Revoke that key only | Same as above for that key. |

A plain rotation does not help against a leak: the old key stays in the set and still verifies licences, including backdated
ones, until `retire_after`. `revoke` refuses the active key (`409 key_is_current`), so rotate first.

## 2. Rotate

Preconditions, checked before the TOTP code is typed:

- Backup per [infra/production/backup/README.md](../../infra/production/backup/README.md) (production; `backup-restore.md` is staging-only): last run printed `BACKUP OK`, newer than 26 hours. The script checks that
  every `signing_key` row has its `<key_id>.pem` in the key archive. The restore tests have been done this month (monthly, see `infra/production/backup/README.md`).
- Worker is up and the API and worker share the same keys volume (`SIGNING_KEYS_DIR`), or the worker cannot sign with the new key.
- Dashboard (`GET /admin/v1/dashboard`) shows `outbox.stuck` of 0. No deploy, restore or migration is running.
- The owner has the authenticator and can wait for the next 30-second code. A code is single-use.
- Pick a quiet hour. Issuance waits only while the rotation transaction runs.

Steps:

1. UI: sign in, open the Keys page ("Ključevi"), press "Rotiraj ključ", read the dialog, "Nastavi", enter a fresh TOTP code.
   API alternative (placeholders only):
   `curl -s -X POST https://admin.ald1n.com/admin/v1/keys/rotate -H "Authorization: Bearer <TOKEN>" -H "X-TOTP: <CODE>"`
2. Expected: `201 { newKeyId }` (UI shows the new active key id). Key ids look like `sig-<UTC timestamp>-<suffix>`.
3. Not 201 means nothing changed. The transaction rolls back, and the new `.pem` is deleted only when the database confirms the
   key was not committed. See section 7 for a 503.

What the code did, in one transaction under the exclusive rotation lock (`KEY_ROTATION_LOCK`):

- Wrote the new private key file (`wx`, never overwrites), then inserted the new key as `active`.
- Moved the previous key to `retiring` with `active_until` = now and `retire_after` = now + the largest `lease_days + grace_days`
  over all products (37 days if there are none, capped at 90).
- Marked retiring keys whose `retire_after` has passed as `retired`; they drop out of the new set.
- Published a new key set (`issued_at` strictly later than the last one) **signed by the previous key**, and audited `key.rotate`.

Rotation does not enqueue any re-issue. Licences already issued stay as they are.

## 3. Revoke (suspected compromise only)

After rotating, with a second fresh TOTP code (wait for the next 30-second code):

`POST /admin/v1/keys/<OLD_KEY_ID>/revoke` with the same headers, or in the web UI: Keys screen, the "Opozovi ključ" button on the row
of a key with status "Povlači se" (`retiring`; the active and the already retired key have no button), a warning dialog, "Nastavi",
then a fresh code. Revoke only when the key may have leaked, never after a routine rotation (the old key retires by itself when
`retire_after` passes). Before: check the "Red događaja" screen and the worker. After: confirm nothing is stuck.

- `200 { keyId, status: "retired", alreadyRetired }`. Repeating it returns `alreadyRetired: true` and writes nothing.
- `404 key_not_found`, `409 key_is_current` (rotate first).
- The key becomes `retired`, `retire_after` = now, a new set without it is published (signed by the current key), audit `keys.revoke`.
- A `subscription.changed` outbox event is queued for every subscription with an active installation that has a licence signed by
  that key. The worker re-issues those licences with the current key. Watch the outbox drain.
- The old `.pem` stays on disk as evidence. Remove it by hand only after the incident is closed and a backup without it is accepted.
- Whether an installation pinned to a root set that lists the revoked key can still walk the chain: yes by the `acceptKeySet` rules
  (each set must be signed by a key that is open-ended in the previously accepted set; Platform Kit `keyset.ts:114-126`), read not run.

## 4. Licences and signed license checks

- A licence and a `/v1/licenses/check` answer carry the `key_id` of the key that signed them. The hub looks that key up in its trusted
  key set with `findKey(keySet, key_id, issued_at)` ([signed-license-check.md](../contracts/signed-license-check.md)), so the window
  `active_from`..`active_until` of the key matters. I did not read `findKey` itself: **unverified** beyond the contract text.
- Old licences signed by the retiring key keep verifying while that key is in the published set.
- A key leaves the set only in `rotate` (once `retire_after` has passed) or in `revoke`. In `keys.service.ts` nothing removes it
  on a timer; I did not check the worker for such a job (**unverified**).
- From the rotation on, new licences and renewals are stamped with the new key; `issued_at` is never earlier than the new key's
  `active_from`. Each `/v1/licenses/check` answer is signed by the key active at that moment.
- Issuance and checks take the shared lock, so none is stamped with a key that a rotation just retired.

## 5. What installations, hub and POS gateway must do

- Installations learn the new key by themselves: a licence or check answer with an unknown `key_id` makes them call
  `GET /v1/keys?since=<their trusted issued_at>` and feed each returned set (oldest first, max 50 per page) to `acceptKeySet`
  ([installation-api.md](../installation-api.md), "Walking the chain of trust"). Nothing is pushed to them.
- Responses are cached for 5 minutes (`max-age=300`); `GET /v1/keys` is limited to 60 requests per minute per address.
- Outbound HTTPS to `admin.ald1n.com:443` must work, or the chain walk fails.
- New installs and any re-pin: pin the **bare form** `{issued_at, keys}` taken from the current set, never the envelope.
  Hotel builds from before 19 Dec 2026 and the POS gateway (`CENTRAL_ADMIN_ROOT_KEYSET`) need it. The POS gateway is NOT fixed (read on
  2026-12-23): `parseRootKeySet` accepts an envelope, but verifies it against its own keys, and after a rotation the newest set is signed by
  the key that the same set retires, so it is refused (`apps/site-gateway/src/licensing/licence-manager.ts:132-138`). Steps: [production-deploy-plan.md](../production-deploy-plan.md) section 8, "Pinning a gateway after a rotation".
- No re-pin is needed after a routine rotation: gateways walk the chain from their pinned set.
- The hotel/POS client code that walks the chain is not in this repo, but it was read on 2026-12-23 and both walk `?since=` (POS gateway
  `licence-manager.ts:528-556`, hotel hub `central-admin.client.ts:290-301`); not run.

## 6. Verify after rotating

1. `curl -s https://admin.ald1n.com/v1/keys | jq .payload.keys`: new key with `active_until: null`, old key with a date. Keys
   from an earlier rotation inside their `retire_after` window are listed too, so there can be more than two.
2. `GET /admin/v1/keys` (operator token): old key `retiring` with `retireAfter`, new key `active`. `latestKeySetIssuedAt` equals
   `payload.issued_at` from step 1. Dashboard `keys.activeKeyId` equals `newKeyId`.
3. A `/v1/licenses/check` call (hosted API, service token): `signed.key_id` equals the new key id.
4. An installation still activates and receives a licence. Use a test activation code on a test subscription (**unverified** that a
   suitable one exists in production; do not create real customer data for this).
5. Run `infra/production/backup/backup.sh` again now, then `restore-test-keys.sh` with the new active key id. Until it finishes, the new private key exists only on the NAS. Then follow the logs for a few days
   (`signing_key_unavailable`).

## 7. Rollback and what not to do

- There is no un-rotate. The controller has only `rotate` and `revoke`. Going back means restoring the database and keys from a
  backup taken before the rotation, which also drops every licence signed since. Owner's decision only.
- `503 signing_key_unavailable`: the `.pem` of a key is missing or does not match its row. Restore that file from the latest key
  archive into the keys volume. Do not generate a replacement.
- Never delete a `.pem` of an `active` or `retiring` key. The code reads the active key's file for signing, and a rotation reads
  the previous active key's file to sign the new set. The backup and the restore drill also fail without a file for each such key.
- Never overwrite or hand-edit `signing_key` or `key_set` rows, and never run two rotations at once.
- A bad new key with intact files is fixed forward: old licences still verify, new ones are signed by the new key.
- Do not copy the signed envelope into a pin, and never paste a private key or `.pem` anywhere.
