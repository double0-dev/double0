import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentKind, InsightsEvent } from './schema';

/**
 * Which agent conversation belongs to which double0 session.
 * Each tab's resume record - `<userData>/<agent>-sessions/<tab>`,
 * written by the agent's own SessionStart hook or plugin, never by main -
 * holds the conversation the tab is in now; a `/clear` or `/resume` moves it
 * on. A scan notes every (tab, conversation) pair it has not seen as an
 * `agent` link, so a conversation keeps its session after the record moves
 * on or the tab closes. The tab is the session's conversation tab (named by
 * the session's id) or a "+" tab its saved layout lists.
 */
export const RECORD_DIRS: readonly { dir: string; agent: AgentKind }[] = [
  { dir: 'claude-sessions', agent: 'claude' },
  { dir: 'codex-sessions', agent: 'codex' },
  { dir: 'opencode-sessions', agent: 'opencode' },
];

/** A record's own file: a uuid-ish name, no extension (`.transcript`, `.pid` are its siblings). */
const RECORD_NAME = /^[0-9a-z-]{8,64}$/i;
/** A conversation id as the agents write them (uuid, `ses_…`, a Codex thread). */
const AGENT_ID = /^[\w-]{6,128}$/;

export type LinkDeps = {
  /** Whether a double0 session with this id exists. */
  isSession: (id: string) => Promise<boolean>;
  /** The sessions whose saved layout has a tab with this id. */
  sessionsOfTab: (tabId: string) => Promise<string[]>;
  record: (ev: InsightsEvent) => void;
  now?: () => number;
};

export const linkKey = (agent: AgentKind, agentSession: string, session: string): string =>
  `${agent}\u001f${agentSession}\u001f${session}`;

/** The links already recorded, so a scan never writes one twice. */
export function seenLinks(events: readonly InsightsEvent[]): Set<string> {
  const seen = new Set<string>();
  for (const ev of events)
    if (ev.e === 'agent') seen.add(linkKey(ev.agent, ev.agentSession, ev.session));
  return seen;
}

export async function scanRecords(
  userData: string,
  seen: Set<string>,
  deps: LinkDeps,
): Promise<number> {
  const now = deps.now ?? Date.now;
  let added = 0;
  for (const { dir, agent } of RECORD_DIRS) {
    let names: string[];
    try {
      names = await readdir(join(userData, dir));
    } catch {
      continue;
    }
    for (const tab of names) {
      if (!RECORD_NAME.test(tab)) continue;
      let id: string;
      try {
        id = (await readFile(join(userData, dir, tab), 'utf8')).trim();
      } catch {
        continue;
      }
      if (!AGENT_ID.test(id)) continue;
      const sessions = (await deps.isSession(tab)) ? [tab] : await deps.sessionsOfTab(tab);
      // A tab in no session's layout (closed, never saved) says nothing.
      if (sessions.length !== 1) continue;
      const session = sessions[0];
      const key = linkKey(agent, id, session);
      if (seen.has(key)) continue;
      seen.add(key);
      deps.record({ t: now(), e: 'agent', agent, agentSession: id, session });
      added += 1;
    }
  }
  return added;
}
