CREATE TABLE item_thread_turns (
  seq INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  question TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'answered', 'failed', 'stopped')),
  attempt INTEGER NOT NULL DEFAULT 1,
  deadline INTEGER NOT NULL,
  answer TEXT,
  failure TEXT,
  note_id TEXT,
  UNIQUE (user_id, item_id, id)
);
CREATE INDEX item_thread_turn_order ON item_thread_turns (user_id, item_id, seq);
CREATE UNIQUE INDEX item_thread_one_pending ON item_thread_turns (user_id, item_id) WHERE status = 'pending';
