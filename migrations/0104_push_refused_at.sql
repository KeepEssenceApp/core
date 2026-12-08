-- When the push service refused a notification for this device (its answer at the one retry was a 4xx other than
-- 404 / 410 / 413 / 429): the hour of it. NULL: the last one was not refused. Set and emptied in
-- src/services/notify.ts; a device that registers again gets a new row, so it starts empty.
-- Additive only: a core of an earlier version does not read or write this column.
ALTER TABLE push_targets ADD COLUMN refused_at INTEGER;
