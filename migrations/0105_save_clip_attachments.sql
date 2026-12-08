-- r7.7 (spec#44): one save carries a page and a copied text, a second press adds a picture of the screen to the item
-- just saved, and a device keeps its last refused save. Only additions: no column and no row that exists is changed.

-- The copied text that came with a link (`ItemDetail.clip_text`), as it was received. `clip_text_key` is the key a
-- text item has in `url_key` (`text:` and the SHA-256 of the words with their spacing folded), so that a text saved
-- later with the same words is found as a duplicate of the item that carries them.
ALTER TABLE items ADD COLUMN clip_text TEXT;
ALTER TABLE items ADD COLUMN clip_text_key TEXT;
CREATE INDEX items_clip_text ON items (user_id, clip_text_key) WHERE archived_at IS NULL AND clip_text_key IS NOT NULL;

-- The pictures of an item (`Item.attachment_ids`): those saved with it, in the order of the request, then those
-- added after it was saved, the first added first. `seq` is that order. Each row is one reference to its file
-- (`assets.refs`), taken in the batch that writes the row and given back in the batch that removes the item.
CREATE TABLE item_attachments (
  seq INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX item_attachments_item ON item_attachments (item_id, asset_id);
-- The storage count asks for the files of a user's pictures and the items they are on from the first index alone,
-- and whether each of those items is living from the second alone (COUNTS in src/services/assets.ts): the item's
-- row, with its body, is not opened (`archived_at` is in the index for that: without it the row is read to see that
-- the column is NULL). The second index starts with the item's id, not with the user: an index that starts with the
-- user is one the lists of a user's items could be read from, in the order of the ids, and some of those lists have
-- no order of their own (two tests of test/qa-128.test.ts fail with it).
CREATE INDEX item_attachments_user ON item_attachments (user_id, item_id, asset_id);
CREATE INDEX items_live_id ON items (id, user_id, archived_at) WHERE archived_at IS NULL;

-- The fingerprints of copied texts the core has seen (`x-shared-rules.clip_key`), each with the item that holds the
-- text: SHA-256 of the string as it was received, 64 lower-case hexadecimal characters. Never the text. A row goes
-- with its item; a fingerprint whose item is no longer living is not "seen".
CREATE TABLE clip_keys (
  user_id TEXT NOT NULL,
  clip_key TEXT NOT NULL,
  item_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, clip_key)
);
CREATE INDEX clip_keys_item ON clip_keys (user_id, item_id);

-- `Device.last_failed`: the last save of the device that was refused. Written with `last_save` when that is written
-- as refused, with the same time, kind and reason, and at no other moment; a later save that went through leaves it.
ALTER TABLE devices ADD COLUMN last_failed_at INTEGER;
ALTER TABLE devices ADD COLUMN last_failed_kind TEXT;
ALTER TABLE devices ADD COLUMN last_failed_reason TEXT;
