-- core#250 (spec#119): a key the user made and revoked is recognised when it is sent again.
--
-- `keys.revoked_hash`: the SHA-256 of a key made with `POST /v1/keys`, from the moment it is revoked. The revoke
-- moves it here out of `key_hash`, which is NULL from then on as before: nothing lets a request in by this column.
-- It is read in one place, for a credential that was not let in: is it this key, so that the answer is 401
-- `key_revoked` and the record of the key says that it was tried again. It opens nothing, and the key cannot be had
-- back from it. It is kept for at most 30 days after the revoke: the hourly work sets it to NULL once they are
-- over, and the row itself goes, as before, once no line of the key's record is left.
-- NULL for every other row: a key that works, a device connected earlier that is listed as a key (its credential is
-- in `devices`, and a revoked device is answered as before), and every key that was revoked before this file ran.
-- Nothing is filled in for those: their hash was removed when they were revoked, so they are answered as a
-- credential the core does not know, as before.
--
-- One nullable column and one index on it, over the rows that have it. No row is changed or removed, no column that
-- exists is touched. A process of the version before names its columns when it writes a key and never reads this
-- one, so it can run beside one of this version on the same database: a key it revokes meanwhile keeps no hash, and
-- one this version revoked is, to it, a credential it does not know.
ALTER TABLE keys ADD COLUMN revoked_hash TEXT;
CREATE INDEX IF NOT EXISTS keys_revoked_hash ON keys (revoked_hash) WHERE revoked_hash IS NOT NULL;
