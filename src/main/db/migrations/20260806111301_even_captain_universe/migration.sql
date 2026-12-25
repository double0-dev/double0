CREATE TABLE "task_tag_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"taskId" uuid NOT NULL,
	"tagId" uuid NOT NULL,
	"ownerId" uuid DEFAULT '00000000-0000-4000-8000-000000000000' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
INSERT INTO "task_tag_links" ("taskId", "tagId", "ownerId") SELECT "id", "tagId", "ownerId" FROM "tasks" WHERE "tagId" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" DROP CONSTRAINT "tasks_tagId_task_tags_id_fkey";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "tagId";--> statement-breakpoint
CREATE INDEX "task_tag_links_taskId_idx" ON "task_tag_links" ("taskId");--> statement-breakpoint
CREATE INDEX "task_tag_links_tagId_idx" ON "task_tag_links" ("tagId");--> statement-breakpoint
CREATE UNIQUE INDEX "task_tag_links_taskId_tagId_uniq" ON "task_tag_links" ("taskId","tagId");--> statement-breakpoint
ALTER TABLE "task_tag_links" ADD CONSTRAINT "task_tag_links_taskId_tasks_id_fkey" FOREIGN KEY ("taskId") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_tag_links" ADD CONSTRAINT "task_tag_links_tagId_task_tags_id_fkey" FOREIGN KEY ("tagId") REFERENCES "task_tags"("id") ON DELETE CASCADE;