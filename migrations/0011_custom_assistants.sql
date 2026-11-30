-- What the user asks of an assistant they made in the product (a custom assistant): given to the
-- model with every question it answers. NULL for every other assistant.
ALTER TABLE assistants ADD COLUMN instructions TEXT;
