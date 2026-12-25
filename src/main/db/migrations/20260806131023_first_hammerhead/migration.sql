ALTER TABLE "tasks" ADD COLUMN "number" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE "tasks" SET "number" = numbered.rn
FROM (
  SELECT "id", ROW_NUMBER() OVER (PARTITION BY "boardId" ORDER BY "createdAt", "id") AS rn
  FROM "tasks"
) AS numbered
WHERE "tasks"."id" = numbered."id";
