-- Deleting a task or doc now soft-deletes everything below it along `parent_id` (subtasks, child
-- docs, comments, files) under the same timestamp. Rows left live under a task or doc deleted
-- before that change get the deletion time of their nearest deleted task or doc, so they stop
-- showing up and the retention purge removes them together with it.
WITH RECURSIVE "doomed" ("id", "deleted_at") AS (
  SELECT "child"."id", "parent"."deleted_at"
  FROM "entities" "child"
  JOIN "entities" "parent" ON "parent"."id" = "child"."parent_id"
  WHERE "child"."deleted_at" IS NULL
    AND "parent"."deleted_at" IS NOT NULL
    AND "parent"."type" IN ('task', 'doc')
  UNION ALL
  SELECT "child"."id", "doomed"."deleted_at"
  FROM "entities" "child"
  JOIN "doomed" ON "child"."parent_id" = "doomed"."id"
  WHERE "child"."deleted_at" IS NULL
)
UPDATE "entities"
SET "deleted_at" = "doomed"."deleted_at", "version" = "entities"."version" + 1
FROM "doomed"
WHERE "entities"."id" = "doomed"."id";
