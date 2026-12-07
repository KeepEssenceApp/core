-- When the push service refused a notification for this device (an answer that is neither a success nor 404 / 410,
-- and the one retry was refused too): the hour of it. NULL: the last one was not refused. Set and emptied in
-- src/services/notify.ts; a device that registers again gets a new row, so it starts empty.
-- Additive only: a core of an earlier version does not read or write this column.
ALTER TABLE push_targets ADD COLUMN refused_at INTEGER;
