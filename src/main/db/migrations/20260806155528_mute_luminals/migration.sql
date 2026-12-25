CREATE TABLE "task_images" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"taskId" uuid NOT NULL,
	"fileName" varchar(256) NOT NULL,
	"mimeType" varchar(32) NOT NULL,
	"byteSize" integer DEFAULT 0 NOT NULL,
	"width" integer DEFAULT 0 NOT NULL,
	"height" integer DEFAULT 0 NOT NULL,
	"sortOrder" double precision DEFAULT 0 NOT NULL,
	"ownerId" uuid DEFAULT '00000000-0000-4000-8000-000000000000' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "task_images_taskId_idx" ON "task_images" ("taskId");--> statement-breakpoint
ALTER TABLE "task_images" ADD CONSTRAINT "task_images_taskId_tasks_id_fkey" FOREIGN KEY ("taskId") REFERENCES "tasks"("id") ON DELETE CASCADE;