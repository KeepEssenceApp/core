-- project#8: which question of a conversation about an item a note was kept from (`NoteSummary.question` and
-- `Note.question` in the contract). Written once, as an answer is kept as a note (handlers/thread.ts): the question
-- of the turn with its line breaks made one space, the same words the note's body opens with, without the label.
-- NULL for every other note, and for every note that was there before this ran: nothing is filled in afterwards,
-- and no reader takes it out of the body. Additive only: one nullable column, no index. A process of the version
-- before names its columns when it writes a note, so it can run beside one of this version on the same database.
ALTER TABLE notes ADD COLUMN question TEXT;
