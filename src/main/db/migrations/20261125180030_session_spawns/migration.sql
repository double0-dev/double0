CREATE TABLE "session_spawns" (
	"id" uuid PRIMARY KEY,
	"parentSessionId" uuid,
	"ownerId" uuid DEFAULT '00000000-0000-4000-8000-000000000000' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "session_spawns" ADD CONSTRAINT "session_spawns_parentSessionId_agent_sessions_id_fkey" FOREIGN KEY ("parentSessionId") REFERENCES "agent_sessions"("id") ON DELETE SET NULL;