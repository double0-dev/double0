CREATE TABLE "jira_boards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"projectId" uuid NOT NULL,
	"connectionId" uuid NOT NULL,
	"projectKey" varchar(64) NOT NULL,
	"name" varchar(256) DEFAULT '' NOT NULL,
	"ownerId" uuid DEFAULT '00000000-0000-4000-8000-000000000000' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "jira_columns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"boardId" uuid NOT NULL,
	"kind" varchar(16) DEFAULT 'filter' NOT NULL,
	"name" varchar(256) NOT NULL,
	"jql" text DEFAULT '' NOT NULL,
	"color" varchar(16) DEFAULT '#a1a1aa' NOT NULL,
	"sortOrder" double precision DEFAULT 0 NOT NULL,
	"ownerId" uuid DEFAULT '00000000-0000-4000-8000-000000000000' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "jira_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"site" varchar(256) NOT NULL,
	"email" varchar(256) NOT NULL,
	"accountId" varchar(128) DEFAULT '' NOT NULL,
	"displayName" varchar(256) DEFAULT '' NOT NULL,
	"ownerId" uuid DEFAULT '00000000-0000-4000-8000-000000000000' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "jira_placements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"boardId" uuid NOT NULL,
	"columnId" uuid,
	"ticketKey" varchar(64) NOT NULL,
	"sessionId" uuid,
	"sortOrder" double precision DEFAULT 0 NOT NULL,
	"ownerId" uuid DEFAULT '00000000-0000-4000-8000-000000000000' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "jira_boards_projectId_idx" ON "jira_boards" ("projectId");--> statement-breakpoint
CREATE INDEX "jira_boards_connectionId_idx" ON "jira_boards" ("connectionId");--> statement-breakpoint
CREATE INDEX "jira_columns_boardId_idx" ON "jira_columns" ("boardId");--> statement-breakpoint
CREATE INDEX "jira_placements_boardId_idx" ON "jira_placements" ("boardId");--> statement-breakpoint
CREATE INDEX "jira_placements_columnId_idx" ON "jira_placements" ("columnId");--> statement-breakpoint
CREATE UNIQUE INDEX "jira_placements_boardId_ticketKey_uniq" ON "jira_placements" ("boardId","ticketKey");--> statement-breakpoint
ALTER TABLE "jira_boards" ADD CONSTRAINT "jira_boards_projectId_projects_id_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "jira_boards" ADD CONSTRAINT "jira_boards_connectionId_jira_connections_id_fkey" FOREIGN KEY ("connectionId") REFERENCES "jira_connections"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "jira_columns" ADD CONSTRAINT "jira_columns_boardId_jira_boards_id_fkey" FOREIGN KEY ("boardId") REFERENCES "jira_boards"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "jira_placements" ADD CONSTRAINT "jira_placements_boardId_jira_boards_id_fkey" FOREIGN KEY ("boardId") REFERENCES "jira_boards"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "jira_placements" ADD CONSTRAINT "jira_placements_columnId_jira_columns_id_fkey" FOREIGN KEY ("columnId") REFERENCES "jira_columns"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "jira_placements" ADD CONSTRAINT "jira_placements_sessionId_agent_sessions_id_fkey" FOREIGN KEY ("sessionId") REFERENCES "agent_sessions"("id") ON DELETE SET NULL;