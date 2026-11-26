-- Every DM and group DM participant holds the same role: the opener used to become the manager,
-- which let them delete the other people's messages and archive the conversation.
UPDATE "channel_members" cm SET "role" = 'member'
FROM "channels" c
WHERE c."id" = cm."channel_id" AND c."kind" IN ('dm', 'group_dm') AND cm."role" = 'manager';
--> statement-breakpoint
UPDATE "access_entries" ae SET "role" = 'commenter'
FROM "channels" c
WHERE c."id" = ae."resource_id" AND c."kind" IN ('dm', 'group_dm')
  AND ae."principal_type" = 'user' AND ae."role" = 'manager';
--> statement-breakpoint
UPDATE "container_access" ca SET "role" = 'commenter'
FROM "channels" c
WHERE c."id" = ca."container_id" AND c."kind" IN ('dm', 'group_dm') AND ca."role" = 'manager';
--> statement-breakpoint
-- DMs can no longer be archived; reopen the ones an opener archived.
UPDATE "channels" SET "archived_at" = NULL
WHERE "kind" IN ('dm', 'group_dm') AND "archived_at" IS NOT NULL;
