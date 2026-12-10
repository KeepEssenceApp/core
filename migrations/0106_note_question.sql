-- project#8: which question of a conversation about an item a note was kept from (`NoteSummary.question` and
-- `Note.question` in the contract). Written as an answer is kept as a note (handlers/thread.ts): the question
-- of the turn with its line breaks made one space, the same words the note body opens with, without the label.
-- NULL for every other note. No reader takes it out of the body, now or later.
--
-- One nullable column, no index. A process of the version before names its columns when it writes a note, so it
-- can run beside one of this version on the same database (a note it keeps meanwhile has NULL here).
ALTER TABLE notes ADD COLUMN question TEXT;

-- The notes kept before this ran get their question once, here, from the first line the core itself wrote:
-- `> 问：…` or `> Question: …` followed by an empty line. What is stored is that line without the label, which is
-- what `keep` stores from now on. The body is not changed, and neither is any other column or the search index.
--
-- Which notes: `notes` has no column that says "kept from a conversation", but the id does. `keep` names the note
-- `note_` and the 64 hex digits of a hash of its turn, and every other note is `note_` and 16 random characters. So
-- a note pasted back or handed back by an assistant stays NULL even when its body opens the same way, and so does
-- a kept note whose first line is not this (nothing after the label, or no empty line after it).
-- `question IS NULL` makes each statement safe to run again: it never replaces a value that is there.
UPDATE notes
SET question = substr(body, 5, instr(body, char(10)) - 5)
WHERE question IS NULL
  AND length(id) = 69 AND substr(id, 1, 5) = 'note_' AND substr(id, 6) NOT GLOB '*[^0-9a-f]*'
  AND substr(body, 1, 4) = '> 问：'
  AND instr(body, char(10)) > 5
  AND substr(body, instr(body, char(10)) + 1, 1) = char(10);

UPDATE notes
SET question = substr(body, 13, instr(body, char(10)) - 13)
WHERE question IS NULL
  AND length(id) = 69 AND substr(id, 1, 5) = 'note_' AND substr(id, 6) NOT GLOB '*[^0-9a-f]*'
  AND substr(body, 1, 12) = '> Question: '
  AND instr(body, char(10)) > 13
  AND substr(body, instr(body, char(10)) + 1, 1) = char(10);
