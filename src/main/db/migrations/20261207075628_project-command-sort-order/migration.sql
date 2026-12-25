ALTER TABLE "project_commands" ADD COLUMN "sortOrder" double precision DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Keep each project's commands where they were (createdAt order) as explicit numbers.
UPDATE "project_commands" AS c SET "sortOrder" = r.n FROM (SELECT "id", row_number() OVER (PARTITION BY "projectId" ORDER BY "createdAt") - 1 AS n FROM "project_commands") AS r WHERE c."id" = r."id";
