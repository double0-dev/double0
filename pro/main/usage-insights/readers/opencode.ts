import type { Rec } from '../schema';

/**
 * OpenCode's database rows → usage records.
 * Rows are updated in place (tokens land at completion), so the indexer
 * re-reads a whole session whenever one of its messages moved and replaces
 * that session's buckets. Pure: the rows come from `node:sqlite` in the
 * worker.
 */
export type OpenCodeSessionRow = { id: string; parent_id: string | null; directory: string };
export type OpenCodeMessageRow = {
  id: string;
  session_id: string;
  time_created: number;
  data: string;
};
export type OpenCodePartRow = { session_id: string; time_created: number; data: string };

/** Tools whose input names the file they change. */
const EDIT_TOOLS = new Set(['edit', 'write', 'patch', 'multiedit']);

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const parse = (s: string): Obj => {
  try {
    return obj(JSON.parse(s));
  } catch {
    return {};
  }
};

/** One session's messages and tool parts → records. */
export function readOpenCodeSession(
  session: OpenCodeSessionRow,
  messages: OpenCodeMessageRow[],
  parts: OpenCodePartRow[],
): Rec[] {
  const subagent = session.parent_id != null;
  const out: Rec[] = [];
  const prompts = new Map<string, number>();
  const turnEnd = new Map<string, number>();
  let lastCwd = session.directory;
  let lastT = 0;
  for (const row of messages) {
    const d = parse(row.data);
    const time = obj(d.time);
    const t = num(time.created) || row.time_created;
    const cwd = str(obj(d.path).cwd) ?? str(obj(d.path).root) ?? session.directory;
    lastCwd = cwd;
    lastT = Math.max(lastT, t);
    const base = { agent: 'opencode' as const, t, cwd, session: session.id, subagent };
    if (d.role === 'user') {
      if (!subagent) out.push({ ...base, k: 'prompt' });
      prompts.set(row.id, t);
      continue;
    }
    if (d.role !== 'assistant') continue;
    if (d.error) out.push({ ...base, k: 'fail' });
    const model = str(d.modelID);
    const tokens = obj(d.tokens);
    const cache = obj(tokens.cache);
    const usage = {
      input: num(tokens.input),
      cacheRead: num(cache.read),
      cacheWrite5m: num(cache.write),
      cacheWrite1h: 0,
      output: num(tokens.output) + num(tokens.reasoning),
      reasoning: num(tokens.reasoning),
      webSearches: 0,
    };
    const parent = str(d.parentID);
    const done = num(time.completed);
    if (parent && done) turnEnd.set(parent, Math.max(turnEnd.get(parent) ?? 0, done));
    if (!model || Object.values(usage).every((n) => n === 0)) continue;
    const cost = typeof d.cost === 'number' && d.cost > 0 ? d.cost : undefined;
    out.push({ ...base, k: 'resp', id: null, model, usage, ...(cost ? { cost } : {}) });
  }
  for (const [id, start] of prompts) {
    const end = turnEnd.get(id);
    if (end && end >= start && !subagent)
      out.push({
        agent: 'opencode',
        t: end,
        cwd: lastCwd,
        session: session.id,
        subagent,
        k: 'turn',
        ms: end - start,
      });
  }
  for (const row of parts) {
    const d = parse(row.data);
    if (d.type !== 'tool') continue;
    const name = str(d.tool);
    if (!name) continue;
    const file = EDIT_TOOLS.has(name) ? str(obj(obj(d.state).input).filePath) : null;
    out.push({
      agent: 'opencode',
      t: row.time_created || lastT,
      cwd: lastCwd,
      session: session.id,
      subagent,
      k: 'tools',
      tools: { [name]: 1 },
      files: file ? [file] : [],
    });
  }
  return out;
}
