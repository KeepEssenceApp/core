-- core#137: an item whose analysis failed because the model's side was down (5xx, 429, no answer in time, no
-- connection) is not called unreadable, however often that happened: it stays waiting for its analysis and is
-- tried again, once a minute for the first 60 such failures and once every 15 minutes after them, with no limit.
--
-- `analysis_outage_attempts`: how often the built-in assistant's request about the item got no answer for that
-- reason. Counted apart from `analysis_attempts`, which from now on counts only the failures the item may be given
-- up for (the model answered and the answer could not be used): three of those and it is handed in as unreadable,
-- as before, whatever this column says.
-- `analysis_retry_at`: the item is not handed out for analysis before this moment (ms). NULL: no wait.
--
-- Two columns of `items`, no index, and no row is changed: every item there is starts at 0 and NULL, and its
-- `analysis_attempts` stays what it is. A process of the version before names its columns when it writes an item
-- and does not read these two, so it can run beside one of this version on the same database (it hands an item out
-- without looking at `analysis_retry_at`, and counts every failure in `analysis_attempts`, as it always did).
ALTER TABLE items ADD COLUMN analysis_outage_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE items ADD COLUMN analysis_retry_at INTEGER;
