-- core#186 (spec#66): fixed keys for assistants, and the record of what was done with each.
--
-- Three new tables and their indexes. Nothing else: no table that exists is changed, no column is added to one, no
-- row is written, changed or removed. Every statement is `IF NOT EXISTS`, so the file can be run a second time and
-- leaves what the first run made as it is. A process of the version before never names these tables, so it can run
-- beside one of this version on the same database.
--
-- `keys`: one row for a key the user made (`POST /v1/keys`), and one for a device with the save tier that was
-- connected before keys existed, once it is used or renamed as a key (its `id` is then the device's id, and
-- `device_id` says so; such a row has no hash: the device keeps its own credential in `devices`).
--   `key_hash`        SHA-256 of the key, what a request is compared against. NULL for a device's row, and after
--                     the key was revoked. The key itself is in no column.
--   `head`, `tail`    the first characters (the prefix and four more) and the last four, for what a page shows in
--                     place of the key.
--   `cipher`          only while the switch `key_copy` was on when the key was made: the key encrypted with
--                     AES-256-GCM (nonce and ciphertext, base64url), under the master key whose number is in
--                     `cipher_version`. The master key is in the server's configuration and in no table.
--   `assistant_id`    for an `analyzer` key, the assistant that stands for it (a row of `assistants`).
--   `last_used_*`     when it was last used, by whom, and for what (the word of the record below).
--   `last_save_*`, `last_failed_*`   what `devices` holds for a device (core#102, r7.7): the last final answer on
--                     the way of a save, which is also the gate of "add to the item just saved".
CREATE TABLE IF NOT EXISTS keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  key_hash TEXT,
  head TEXT NOT NULL DEFAULT '',
  tail TEXT NOT NULL DEFAULT '',
  cipher TEXT,
  cipher_version INTEGER,
  device_id TEXT,
  assistant_id TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  last_used_by TEXT,
  last_action TEXT,
  last_save_at INTEGER,
  last_save_result TEXT,
  last_save_kind TEXT,
  last_save_item_id TEXT,
  last_save_reason TEXT,
  last_failed_at INTEGER,
  last_failed_kind TEXT,
  last_failed_reason TEXT,
  revoked_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS keys_hash ON keys (key_hash) WHERE key_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS keys_user ON keys (user_id, created_at);
CREATE INDEX IF NOT EXISTS keys_assistant ON keys (assistant_id) WHERE assistant_id IS NOT NULL;

-- The record of a key's use, the merged lines: reading and working, one row for a key, a day (in the user's time
-- zone), an action and a caller. `client` is '' for the callers beyond the limit of one day and for a caller that
-- gave no name. `expires_at`: thirty days after the end of that day.
CREATE TABLE IF NOT EXISTS key_activity_daily (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  day TEXT NOT NULL,
  action TEXT NOT NULL,
  client TEXT NOT NULL DEFAULT '',
  count INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS key_activity_daily_line ON key_activity_daily (key_id, day, action, client);
CREATE INDEX IF NOT EXISTS key_activity_daily_expires ON key_activity_daily (expires_at);

-- The record of a key's use, the lines of their own: a change (save, mark, edit, clear_thread, attach, delete) and
-- a copy of the key. Of an item a row holds the id and nothing else. `title` is NULL in every row but one kind:
-- an item deleted with the key while the switch `key_delete_keeps_title` was on. `expires_at`: thirty days after
-- `at`.
CREATE TABLE IF NOT EXISTS key_activity (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  action TEXT NOT NULL,
  client TEXT,
  item_id TEXT,
  title TEXT,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS key_activity_key ON key_activity (key_id, at);
CREATE INDEX IF NOT EXISTS key_activity_expires ON key_activity (expires_at);
