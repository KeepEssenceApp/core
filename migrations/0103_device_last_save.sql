-- core#102: what became of the last save a device sent (`Device.last_save` in the contract). One per device, the
-- newer one over the older: no table and no index of its own. All five are NULL until the device gets its first
-- final answer on the way of a save; `last_save_item_id` is there for saved / duplicate, `last_save_reason` for
-- refused. No address, no title, no text and no sentence is kept here. Written by src/services/last-save.ts.
ALTER TABLE devices ADD COLUMN last_save_at INTEGER;
ALTER TABLE devices ADD COLUMN last_save_result TEXT;
ALTER TABLE devices ADD COLUMN last_save_kind TEXT;
ALTER TABLE devices ADD COLUMN last_save_item_id TEXT;
ALTER TABLE devices ADD COLUMN last_save_reason TEXT;
