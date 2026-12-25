CREATE TABLE "project_agent_tools" (
	"id" uuid PRIMARY KEY,
	"commands" boolean DEFAULT true NOT NULL,
	"workspace" boolean DEFAULT true NOT NULL,
	"tasks" boolean DEFAULT true NOT NULL,
	"sessions" boolean DEFAULT false NOT NULL,
	"ownerId" uuid DEFAULT '00000000-0000-4000-8000-000000000000' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "project_agent_tools" ADD CONSTRAINT "project_agent_tools_id_projects_id_fkey" FOREIGN KEY ("id") REFERENCES "projects"("id") ON DELETE CASCADE;