import type { Rec, RespRec, Usage } from '../schema';

/**
 * Claude Code's transcript lines → usage records.
 * The format is Claude's internal one: read leniently, skip
 * what does not parse, never throw. Pure.
 *
 * One API response is written as several assistant entries (one per content
 * block) sharing a `requestId`; earlier ones carry a placeholder
 * `output_tokens`. Every entry becomes a record with that id - the bucket
 * store counts the response once and keeps the largest figures it sees.
 */

/** Tools whose input names the file they change. */
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** Cheap check before `JSON.parse`: the line kinds this reader uses. */
export function claudeLineWanted(line: string): boolean {
  if (line.includes('"type":"assistant"')) return true;
  if (line.includes('"type":"system"'))
    return line.includes('"turn_duration"') || line.includes('"compact_boundary"');
  if (line.includes('"type":"user"'))
    return !line.includes('"tool_result"') || line.includes('[Request interrupted');
  return false;
}

export type ClaudeFileContext = {
  /** True for `<session>/subagents/agent-*.jsonl`. */
  subagent: boolean;
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

function usageOf(u: Obj): Usage {
  const cache = obj(u.cache_creation);
  const w5 = num(cache.ephemeral_5m_input_tokens);
  const w1 = num(cache.ephemeral_1h_input_tokens);
  // Older entries have only the total: count it as 5-minute writes.
  const total = num(u.cache_creation_input_tokens);
  return {
    input: num(u.input_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    cacheWrite5m: w5 || w1 ? w5 : total,
    cacheWrite1h: w1,
    output: num(u.output_tokens),
    reasoning: num(obj(u.output_tokens_details).thinking_tokens),
    webSearches: num(obj(u.server_tool_use).web_search_requests),
  };
}

/** Is a user entry's text something the user typed (not a command echo or hand-back)? */
function isTypedPrompt(text: string): boolean {
  const t = text.trimStart();
  if (!t) return false;
  return !(
    t.startsWith('<command-') ||
    t.startsWith('<local-command') ||
    t.startsWith('<task-notification') ||
    t.startsWith('<agent-message') ||
    t.startsWith('<system-reminder') ||
    t.startsWith('Caveat:')
  );
}

/** One transcript line → records (none for a line this does not read). */
export function readClaudeLine(line: string, ctx: ClaudeFileContext): Rec[] {
  if (!claudeLineWanted(line)) return [];
  let d: Obj;
  try {
    d = obj(JSON.parse(line));
  } catch {
    return [];
  }
  const t = Date.parse(String(d.timestamp ?? ''));
  const session = str(d.sessionId);
  const cwd = str(d.cwd);
  if (!Number.isFinite(t) || !session || !cwd) return [];
  const base = { agent: 'claude' as const, t, cwd, session, subagent: ctx.subagent };

  if (d.type === 'system') {
    if (d.subtype === 'turn_duration') {
      const ms = num(d.durationMs);
      return ms > 0 ? [{ ...base, k: 'turn', ms }] : [];
    }
    if (d.subtype === 'compact_boundary') return [{ ...base, k: 'compact' }];
    return [];
  }

  const message = obj(d.message);
  if (d.type === 'user') {
    if (d.isMeta === true || ctx.subagent) return interruptOnly(message, base);
    const content = message.content;
    if (typeof content === 'string') {
      if (content.startsWith('[Request interrupted')) return [{ ...base, k: 'interrupt' }];
      return isTypedPrompt(content) ? [{ ...base, k: 'prompt' }] : [];
    }
    if (!Array.isArray(content)) return [];
    const blocks = content.map(obj);
    if (
      blocks.some(
        (b) => b.type === 'text' && String(b.text ?? '').startsWith('[Request interrupted'),
      )
    )
      return [{ ...base, k: 'interrupt' }];
    if (blocks.some((b) => b.type === 'tool_result')) return [];
    const typed = blocks.some(
      (b) => b.type === 'image' || (b.type === 'text' && isTypedPrompt(String(b.text ?? ''))),
    );
    return typed ? [{ ...base, k: 'prompt' }] : [];
  }

  if (d.type !== 'assistant') return [];
  const model = str(message.model);
  if (d.isApiErrorMessage === true || model === '<synthetic>') return [{ ...base, k: 'fail' }];
  if (!model) return [];
  const tools: Record<string, number> = {};
  const files: string[] = [];
  for (const b of Array.isArray(message.content) ? message.content.map(obj) : []) {
    if (b.type !== 'tool_use') continue;
    const name = str(b.name);
    if (!name) continue;
    tools[name] = (tools[name] ?? 0) + 1;
    if (EDIT_TOOLS.has(name)) {
      const input = obj(b.input);
      const file = str(input.file_path) ?? str(input.notebook_path);
      if (file) files.push(file);
    }
  }
  const u = obj(message.usage);
  const rec: RespRec = {
    ...base,
    k: 'resp',
    id: str(d.requestId) ?? str(message.id),
    model,
    usage: usageOf(u),
    branch: str(d.gitBranch),
    effort: str(d.effort),
    thinkingMs: num(d.thinkingDurationMs),
  };
  if (u.speed === 'fast') rec.fast = true;
  if (u.inference_geo === 'us') rec.geoUs = true;
  if (Object.keys(tools).length) rec.tools = tools;
  if (files.length) rec.files = files;
  return [rec];
}

/** A subagent's or meta user entry counts only as an interrupt. */
function interruptOnly(
  message: Obj,
  base: { agent: 'claude'; t: number; cwd: string; session: string; subagent: boolean },
): Rec[] {
  const c = message.content;
  const text =
    typeof c === 'string'
      ? c
      : Array.isArray(c)
        ? c
            .map(obj)
            .map((b) => String(b.text ?? ''))
            .join('\n')
        : '';
  return text.startsWith('[Request interrupted') ? [{ ...base, k: 'interrupt' }] : [];
}
