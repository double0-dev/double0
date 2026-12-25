import { DatabaseSync } from 'node:sqlite';
import type { OpenCodeReader } from './indexer';
import type { OpenCodeMessageRow, OpenCodePartRow, OpenCodeSessionRow } from './readers/opencode';

/**
 * OpenCode's live database, read-only through `node:sqlite`
 * (checked under Electron's Node 24.22, which opens the WAL
 * database with `readOnly`). Never the `sqlite3` CLI (absent on Windows and
 * many Linux installs), never a write. Rows are updated in place, so a pass
 * reads every session one of whose messages moved past the cursor.
 */
export const readOpenCodeDb: OpenCodeReader = (path, cursor) => {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch {
    return null;
  }
  try {
    const changed = db
      .prepare(
        'SELECT session_id AS id, MAX(time_updated) AS updated FROM message WHERE time_updated > ? GROUP BY session_id',
      )
      .all(cursor) as { id: string; updated: number }[];
    let next = cursor;
    const sessionStmt = db.prepare('SELECT id, parent_id, directory FROM session WHERE id = ?');
    const messageStmt = db.prepare(
      'SELECT id, session_id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id',
    );
    const partStmt = db.prepare(
      "SELECT session_id, time_created, data FROM part WHERE session_id = ? AND json_extract(data, '$.type') = 'tool'",
    );
    const sessions = [];
    for (const { id, updated } of changed) {
      next = Math.max(next, updated);
      const session = sessionStmt.get(id) as OpenCodeSessionRow | undefined;
      if (!session) continue;
      sessions.push({
        session,
        messages: messageStmt.all(id) as OpenCodeMessageRow[],
        parts: partStmt.all(id) as OpenCodePartRow[],
      });
    }
    return { cursor: next, sessions };
  } catch {
    // A schema this does not know: OpenCode is skipped, the rest indexes.
    return null;
  } finally {
    db.close();
  }
};
