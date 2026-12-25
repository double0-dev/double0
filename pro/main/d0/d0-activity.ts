/**
 * The `d0` activity log:
 * every tier 2-4 action an agent took, appended to
 * `<userData>/agent-activity.jsonl` with who asked, what it did in a line, and
 * - for a data write - its inverse, which only the user can apply (Undo,
 * through gated IPC, never the socket). The file rolls over to `.1` past
 * 2 MB. Pure node over the path handed in.
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import type { RemovedRow } from './actions/commands';
import type { TaskPlace } from './actions/tasks';

/** What an entry's Undo does. */
export type D0Undo =
  | { kind: 'command-add'; id: string }
  | { kind: 'command-remove'; row: RemovedRow }
  /** `d0 tasks add`: the card goes while it is still the agent's. */
  | { kind: 'task-add'; id: string }
  /** `d0 tasks move`: the card goes back while it still sits where it was moved. */
  | { kind: 'task-move'; id: string; from: TaskPlace; toColumnId: string };

export type D0ActivityInput = {
  sessionId: string;
  projectId: string;
  /** The terminal that asked (the window names its agent from it). */
  ptyId: string;
  /** The host that relayed it, by its name. */
  hostLabel?: string;
  /**
   * One of the user's automations did it, not an agent: no
   * terminal asked (`ptyId` is empty) and the window names it a rule.
   */
  ruleId?: string;
  ns: string;
  verb: string;
  /** What happened, as a phrase after the agent's name: `added the command "Dev server"`. */
  text: string;
  undo?: D0Undo;
};

export type D0ActivityEntry = D0ActivityInput & {
  id: string;
  /** ISO time. */
  at: string;
  /** When the user undid it (ISO), if they did. */
  undoneAt?: string;
};

type Line = D0ActivityEntry | { undone: string; at: string };

export const ACTIVITY_MAX_BYTES = 2 * 1024 * 1024;
/** Entries read back for the list (newest first). */
export const ACTIVITY_LIST_MAX = 200;

export type ActivityLog = {
  append: (input: D0ActivityInput) => D0ActivityEntry;
  /** Newest first, each with its undo state. */
  list: (limit?: number) => D0ActivityEntry[];
  find: (id: string) => D0ActivityEntry | null;
  markUndone: (id: string) => D0ActivityEntry | null;
};

export function createActivityLog(opts: {
  file: string;
  maxBytes?: number;
  now?: () => Date;
}): ActivityLog {
  const now = opts.now ?? (() => new Date());
  const max = opts.maxBytes ?? ACTIVITY_MAX_BYTES;

  const write = (line: Line): void => {
    try {
      if (existsSync(opts.file) && statSync(opts.file).size > max)
        renameSync(opts.file, `${opts.file}.1`);
    } catch {
      // A failed roll-over only means a bigger file.
    }
    try {
      appendFileSync(opts.file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    } catch (err) {
      console.warn('[d0] activity log write failed:', err);
    }
  };

  const readLines = (): Line[] => {
    const out: Line[] = [];
    for (const f of [`${opts.file}.1`, opts.file]) {
      let text: string;
      try {
        text = readFileSync(f, 'utf8');
      } catch {
        continue;
      }
      for (const raw of text.split('\n')) {
        if (!raw.trim()) continue;
        try {
          out.push(JSON.parse(raw) as Line);
        } catch {
          // A torn last line from a crash.
        }
      }
    }
    return out;
  };

  // The parsed entries, kept while neither file changed behind our back
  // (size + mtime of both): a list, a find or a `d0 commands add`'s check
  // read up to 4 MB of JSON lines each time otherwise. This process's own
  // writes update the copy in place.
  const filesKey = (): string =>
    [`${opts.file}.1`, opts.file]
      .map((f) => {
        try {
          const st = statSync(f);
          return `${st.size}:${st.mtimeMs}`;
        } catch {
          return '-';
        }
      })
      .join('|');
  let cache: { key: string; entries: Map<string, D0ActivityEntry> } | null = null;

  const entriesNow = (): Map<string, D0ActivityEntry> => {
    const key = filesKey();
    if (cache?.key === key) return cache.entries;
    const entries = new Map<string, D0ActivityEntry>();
    for (const line of readLines()) {
      if ('undone' in line) {
        const e = entries.get(line.undone);
        if (e) e.undoneAt = line.at;
      } else if (typeof line.id === 'string') entries.set(line.id, { ...line });
    }
    cache = { key, entries };
    return entries;
  };

  /** Write `line` and fold it into the copy (re-read instead if a roll-over or another writer moved the files). */
  const writeKept = (line: Line): void => {
    const entries = entriesNow();
    const before = cache?.key;
    write(line);
    if ('undone' in line) {
      const e = entries.get(line.undone);
      if (e) e.undoneAt = line.at;
    } else entries.set(line.id, line);
    const after = filesKey();
    // Only our own append changed the files: keep the copy under the new key.
    if (cache && cache.key === before && cache.entries === entries) cache = { key: after, entries };
  };

  const all = (): D0ActivityEntry[] => [...entriesNow().values()].map((e) => ({ ...e }));

  return {
    append(input) {
      const entry: D0ActivityEntry = { ...input, id: randomUUID(), at: now().toISOString() };
      writeKept({ ...entry });
      return entry;
    },
    list(limit = ACTIVITY_LIST_MAX) {
      return all().reverse().slice(0, limit);
    },
    find(id) {
      const e = entriesNow().get(id);
      return e ? { ...e } : null;
    },
    markUndone(id) {
      const entry = entriesNow().get(id);
      if (!entry) return null;
      const at = now().toISOString();
      writeKept({ undone: id, at });
      return { ...entry, undoneAt: at };
    },
  };
}

/**
 * The names (lower case) of a project's user commands an agent removed
 * through `d0` and nobody restored: `d0 commands add` refuses them, so remove
 * + add cannot replace a user's command with an agent's text under its name.
 * A removed row an agent had added (never kept)
 * does not count - re-adding it is inert until kept anyway.
 */
export function removedUserNamesIn(
  entries: readonly D0ActivityEntry[],
  projectId: string,
): Set<string> {
  const names = new Set<string>();
  for (const e of entries) {
    if (e.projectId !== projectId || e.undoneAt || e.undo?.kind !== 'command-remove') continue;
    if (e.undo.row.addedBy) continue;
    const name = e.undo.row.name.trim().toLowerCase();
    if (name) names.add(name);
  }
  return names;
}
