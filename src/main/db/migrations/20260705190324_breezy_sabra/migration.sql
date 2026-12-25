CREATE TABLE "project_commands" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"projectId" uuid NOT NULL,
	"name" varchar(256) DEFAULT '' NOT NULL,
	"command" text DEFAULT '' NOT NULL,
	"ownerId" uuid DEFAULT '00000000-0000-4000-8000-000000000000' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "project_commands_projectId_idx" ON "project_commands" ("projectId");--> statement-breakpoint
ALTER TABLE "project_commands" ADD CONSTRAINT "project_commands_projectId_projects_id_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE;