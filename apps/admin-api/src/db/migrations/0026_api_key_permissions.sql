-- Permissions the operator held when the key was made. A key may use only these AND what the operator holds now,
-- so promoting an operator never widens a key they already made; demoting one still narrows it at once.
ALTER TABLE api_key ADD COLUMN IF NOT EXISTS permissions text[] NOT NULL DEFAULT '{}';
--> statement-breakpoint
-- Keys that exist today get the operator's current permissions: the most the old rule ever gave them.
UPDATE api_key k SET permissions = COALESCE((
  SELECT array_agg(DISTINCT p.key)
  FROM operator_role orl
  JOIN role_permission rp ON rp.role_id = orl.role_id
  JOIN permission p ON p.id = rp.permission_id
  WHERE orl.operator_id = k.operator_id
), '{}')
WHERE cardinality(k.permissions) = 0;
