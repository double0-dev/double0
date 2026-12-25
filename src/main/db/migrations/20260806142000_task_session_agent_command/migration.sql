-- Data-only. Sessions launched from a task card used to freeze the card's
-- one-shot prompt as their start command and opt out of running it in new
-- terminals - which left the "+" button opening a BLANK shell in what is
-- really a Claude Code session (and re-sent the whole prompt on every app
-- restart). The prompt is one-shot at launch now, so those sessions store the
-- plain agent command and let new terminals inherit it again.
UPDATE "agent_sessions"
SET "start_command" = 'claude', "run_on_new_terminal" = true
WHERE "run_on_new_terminal" = false
  AND "start_command" LIKE 'claude ''%'
  AND "id" IN (SELECT "sessionId" FROM "tasks" WHERE "sessionId" IS NOT NULL);
