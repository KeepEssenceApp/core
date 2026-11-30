-- The conversation a user has about one item with one assistant that answers in the product
-- (the built-in assistant, or a custom assistant). One conversation per user, item and assistant;
-- one row per question the user asked, with the answer once it is there.
-- No foreign key, as everywhere else in this schema: the statements that remove an item, a custom
-- assistant or an account remove these rows too.
CREATE TABLE item_thread_turns (
  seq INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  assistant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  question TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'answered', 'failed', 'stopped')),
  attempt INTEGER NOT NULL DEFAULT 1,
  deadline INTEGER NOT NULL,
  answer TEXT,
  failure TEXT,
  note_id TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, item_id, id)
);
CREATE INDEX item_thread_turn_order ON item_thread_turns (user_id, item_id, assistant_id, seq);
CREATE UNIQUE INDEX item_thread_one_pending ON item_thread_turns (user_id, item_id, assistant_id) WHERE status = 'pending';
