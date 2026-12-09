-- The conversation a user has about one item with the built-in assistant, in the product (project#8).
-- One conversation per user and item; one row per question the user asked, with the answer once it is there.
-- Additive only: one new table and its two indexes. Nothing that was there is changed, so a process of the
-- version before can run beside one of this version on the same database.
--
-- status    pending   the question is recorded and its answer is awaited, until `deadline`
--           answered  `answer` holds the answer (JSON: the text, who signed it, what was read for it)
--           failed    no answer came in time, or the model gave none; `failure` says why (JSON: zh, en)
--           stopped   the user stopped waiting
-- attempt   which asking of this question this is: 1, and one more each time it is asked again.
-- No foreign key, as everywhere else in this schema: the statements that remove an item or an account
-- remove these rows too.
CREATE TABLE item_thread_turns (
  seq INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  id TEXT NOT NULL,
  question TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  deadline INTEGER NOT NULL,
  answer TEXT,
  failure TEXT,
  note_id TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, item_id, id)
);
CREATE INDEX item_thread_turn_order ON item_thread_turns (user_id, item_id, seq);
-- One question at a time in a conversation.
CREATE UNIQUE INDEX item_thread_one_pending ON item_thread_turns (user_id, item_id) WHERE status = 'pending';
