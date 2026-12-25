CREATE TABLE "project_automations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"projectId" uuid NOT NULL,
	"trigger" varchar(32) NOT NULL,
	"action" varchar(32) NOT NULL,
	"commandId" uuid,
	"minutes" integer,
	"enabled" boolean DEFAULT true NOT NULL,
	"sortOrder" double precision DEFAULT 0 NOT NULL,
	"ownerId" uuid DEFAULT '00000000-0000-4000-8000-000000000000' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "project_automations_projectId_idx" ON "project_automations" ("projectId");--> statement-breakpoint
ALTER TABLE "project_automations" ADD CONSTRAINT "project_automations_projectId_projects_id_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE;