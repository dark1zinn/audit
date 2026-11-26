-- DM and group DM members are notified of every message. They used to join with the column default
-- 'mentions', so direct-message notifications never fired.
UPDATE "channel_members" cm SET "notify_level" = 'all'
FROM "channels" c
WHERE c."id" = cm."channel_id" AND c."kind" IN ('dm', 'group_dm') AND cm."notify_level" = 'mentions';
