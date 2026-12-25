CREATE TABLE "project_browser" (
	"id" uuid PRIMARY KEY,
	"agentBrowser" boolean DEFAULT true NOT NULL,
	"agentBrowserEval" boolean DEFAULT false NOT NULL,
	"ownerId" uuid DEFAULT '00000000-0000-4000-8000-000000000000' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "project_browser" ADD CONSTRAINT "project_browser_id_projects_id_fkey" FOREIGN KEY ("id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
-- Backfill (plan 33 › C6): a project whose browser settings differ from the
-- defaults gets its row before the next migration drops the old columns.
INSERT INTO "project_browser" ("id", "agentBrowser", "agentBrowserEval", "ownerId")
SELECT "id", "agentBrowser", "agentBrowserEval", "ownerId" FROM "projects"
WHERE "agentBrowser" = false OR "agentBrowserEval" = true;
