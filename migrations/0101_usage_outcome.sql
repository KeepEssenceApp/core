-- M3, PR 6: what became of each request to the model, and how long it took. Additive only: four columns on
-- usage_records, each one empty or with a default, so every row written before, and every row an older process
-- or an assistant that reports for itself still writes, reads as "one answered request, first attempt".
--
-- duration_ms  how long the model took: on a row with calls > 0, the sum over its answered requests; on the row
--              of a request that got no answer, that request's own time. NULL: not measured (rows written before
--              this, self-reported rows, a hand-in for which the model was not asked).
-- waited_ms    how long the piece of work waited between being due and being started. NULL until the work is
--              done from the jobs table (a later change fills it); the scheduled path leaves it empty.
-- outcome      ok          the hand-in (the default)
--              unreadable  a built-in assistant's hand-in in which an item was handed in as "could not be read"
--              retry       the model answered and was paid but nothing could be handed in (calls > 0), or a
--                          request that got no answer and whose work is tried again (calls = 0)
--              failed      a request that got no answer, on the attempt that took its item to the limit
--              capped      held back by a quota or the breaker, no request sent (written by a later change)
-- attempt      for a request that got no answer: which attempt at the item (analysis), which ask (digest),
--              1 (triage). 1 on every other row.
ALTER TABLE usage_records ADD COLUMN duration_ms INTEGER;
ALTER TABLE usage_records ADD COLUMN waited_ms INTEGER;
ALTER TABLE usage_records ADD COLUMN outcome TEXT NOT NULL DEFAULT 'ok';
ALTER TABLE usage_records ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1;
