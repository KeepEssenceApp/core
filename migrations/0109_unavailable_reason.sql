-- core#167: an item says why its content could not be had, and a picture of an item says where it came from.
--
-- `items.unavailable_reason`: one of the contract's words (`video_only`, `app_only`, `login`, `not_found`), written
-- with `content_unavailable` when the item's address is in the core's list of sources a reader cannot get into
-- (src/services/sources.ts) and nothing of it was had. NULL: the content was had, or the reason is not known. Every
-- item there is starts at NULL, which is what a client is told for it today: no reason.
--
-- `item_attachments.source`: `cover` for the cover picture the reading service gave for the post, kept where the
-- pictures a client sends are. NULL: sent by a client (saved with the item, or added by a second press). Every
-- picture there is was sent by a client, and starts at NULL.
--
-- Two nullable columns, no index, and no row is changed or removed. A process of the version before names its
-- columns when it writes an item or a picture and reads neither of these two, so it can run beside one of this
-- version on the same database (a picture it adds is a client's, NULL; an item it marks as not fetched has no
-- reason, NULL).
ALTER TABLE items ADD COLUMN unavailable_reason TEXT;
ALTER TABLE item_attachments ADD COLUMN source TEXT;
