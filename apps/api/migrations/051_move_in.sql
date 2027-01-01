-- Moving a shop between the online edition and the Windows one: which shop's file was moved in here,
-- and which of its ids stand for this shop's own (the owner, the first branch), so the same shop's
-- next file can be brought in again: {"tenantId": "...", "ids": {"<id in the file>": "<id here>"}}.
ALTER TABLE tenants ADD COLUMN moved_from jsonb;
