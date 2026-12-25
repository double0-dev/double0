CREATE TABLE "task_boards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"projectId" uuid NOT NULL,
	"name" varchar(256) DEFAULT 'Board' NOT NULL,
	"sortOrder" double precision DEFAULT 0 NOT NULL,
	"ownerId" uuid DEFAULT '00000000-0000-4000-8000-000000000000' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "task_columns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"boardId" uuid NOT NULL,
	"name" varchar(256) NOT NULL,
	"color" varchar(16) DEFAULT '#a1a1aa' NOT NULL,
	"sortOrder" double precision DEFAULT 0 NOT NULL,
	"ownerId" uuid DEFAULT '00000000-0000-4000-8000-000000000000' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "task_tags" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"projectId" uuid NOT NULL,
	"name" varchar(64) NOT NULL,
	"color" varchar(16) DEFAULT '#a78bfa' NOT NULL,
	"ownerId" uuid DEFAULT '00000000-0000-4000-8000-000000000000' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"boardId" uuid NOT NULL,
	"columnId" uuid,
	"title" varchar(256) NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"tagId" uuid,
	"sessionId" uuid,
	"sortOrder" double precision DEFAULT 0 NOT NULL,
	"archivedAt" timestamp with time zone,
	"ownerId" uuid DEFAULT '00000000-0000-4000-8000-000000000000' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "task_boards_projectId_idx" ON "task_boards" ("projectId");--> statement-breakpoint
CREATE INDEX "task_columns_boardId_idx" ON "task_columns" ("boardId");--> statement-breakpoint
CREATE INDEX "task_tags_projectId_idx" ON "task_tags" ("projectId");--> statement-breakpoint
CREATE INDEX "tasks_boardId_idx" ON "tasks" ("boardId");--> statement-breakpoint
CREATE INDEX "tasks_columnId_idx" ON "tasks" ("columnId");--> statement-breakpoint
ALTER TABLE "task_boards" ADD CONSTRAINT "task_boards_projectId_projects_id_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_columns" ADD CONSTRAINT "task_columns_boardId_task_boards_id_fkey" FOREIGN KEY ("boardId") REFERENCES "task_boards"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_tags" ADD CONSTRAINT "task_tags_projectId_projects_id_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_boardId_task_boards_id_fkey" FOREIGN KEY ("boardId") REFERENCES "task_boards"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_columnId_task_columns_id_fkey" FOREIGN KEY ("columnId") REFERENCES "task_columns"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_tagId_task_tags_id_fkey" FOREIGN KEY ("tagId") REFERENCES "task_tags"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_sessionId_agent_sessions_id_fkey" FOREIGN KEY ("sessionId") REFERENCES "agent_sessions"("id") ON DELETE SET NULL;