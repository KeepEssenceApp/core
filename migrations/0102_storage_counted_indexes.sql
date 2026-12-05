-- core#97: the two lists the storage count is made from (COUNTS in src/services/assets.ts), each answered from an
-- index alone. Without them the list is found by the user's index and then every row is opened for one column that
-- sits behind the item's body or the note's text; with long bodies that reading is what the count costs.
-- Each WHERE is, word for word, the condition COUNTS puts on that table besides the user: change one, change the other.
CREATE INDEX items_live_asset ON items (user_id, asset_id) WHERE archived_at IS NULL AND asset_id IS NOT NULL;
CREATE INDEX notes_user_assets ON notes (user_id, asset_ids) WHERE asset_ids <> '[]';
