import type { Rec } from '../schema';

/**
 * Codex's rollout lines → usage records. Shapes
 * from the 0.160.0 source, as `agent-chat/codex-rollout.ts` reads them; NOT
 * yet verified against a signed-in rollout (no local one held a
 * `token_count`). Read leniently, never throw.
 *
 * `token_count` carries the thread's cumulative `total_token_usage`; the
 * reader counts the DELTA from the last one it saw (a decrease is a reset),
 * never `last_token_usage` - Codex repeats an event unchanged. OpenAI counts
 * cached input inside input: normalised here so `input` is uncached only.
 * The state carries across incremental reads (it is stored with the file).
 */
export type CodexState = {
  session: string | null;
  cwd: string | null;
  model: string | null;
  /** The last cumulative totals: input, cached, output, reasoning. */
  total: [number, number, number, number] | null;
  /** When the open turn's prompt came (epoch ms). */
  promptAt: number | null;
};

export const emptyCodexState = (): CodexState => ({
  session: null,
  cwd: null,
  model: null,
  total: null,
  promptAt: null,
});

const WANTED = [
  '"session_meta"',
  '"turn_context"',
  '"token_count"',
  '"user_message"',
  '"UserMessage"',
  '"task_complete"',
  '"turn_complete"',
  '"turn_aborted"',
  '"compacted"',
  '"type":"function_call"',
  '"type":"custom_tool_call"',
  '"type":"local_shell_call"',
  '"type":"web_search_call"',
];

export function codexLineWanted(line: string): boolean {
  return WANTED.some((w) => line.includes(w));
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** The files an `apply_patch` input names (`*** Update File: x`, Add, Delete). */
export function patchFiles(patch: string, cwd: string | null): string[] {
  const out: string[] = [];
  for (const m of patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) {
    const p = m[1].trim();
    out.push(p.startsWith('/') || !cwd ? p : `${cwd.replace(/\/$/, '')}/${p}`);
  }
  return out;
}

/** One rollout line → records; `state` is updated in place. */
export function readCodexLine(line: string, state: CodexState): Rec[] {
  if (!codexLineWanted(line)) return [];
  let d: Obj;
  try {
    d = obj(JSON.parse(line));
  } catch {
    return [];
  }
  const t = Date.parse(String(d.timestamp ?? ''));
  const payload = obj(d.payload);
  if (d.type === 'session_meta') {
    state.session = str(payload.id) ?? state.session;
    state.cwd = str(payload.cwd) ?? state.cwd;
    return [];
  }
  if (d.type === 'turn_context') {
    state.model = str(payload.model) ?? state.model;
    state.cwd = str(payload.cwd) ?? state.cwd;
    return [];
  }
  if (!Number.isFinite(t) || !state.session || !state.cwd) return [];
  const base = {
    agent: 'codex' as const,
    t,
    cwd: state.cwd,
    session: state.session,
    subagent: false as const,
  };

  if (d.type === 'compacted') return [{ ...base, k: 'compact' }];

  if (d.type === 'response_item') {
    const type = payload.type;
    const name =
      type === 'function_call' || type === 'custom_tool_call'
        ? str(payload.name)
        : type === 'local_shell_call'
          ? 'local_shell'
          : type === 'web_search_call'
            ? 'web_search'
            : null;
    if (!name) return [];
    const files =
      name === 'apply_patch'
        ? patchFiles(String(payload.input ?? payload.arguments ?? ''), state.cwd)
        : [];
    return [{ ...base, k: 'tools', tools: { [name]: 1 }, files }];
  }

  if (d.type === 'event_msg') {
    // Paginated threads write the prompt as an `item_completed` `UserMessage`.
    const kind = payload.type === 'item_completed' ? obj(payload.item).type : payload.type;
    switch (kind) {
      case 'user_message':
      case 'UserMessage':
        state.promptAt = t;
        return [{ ...base, k: 'prompt' }];
      case 'task_complete':
      case 'turn_complete':
      case 'turn_aborted': {
        const out: Rec[] = [];
        if (kind === 'turn_aborted') out.push({ ...base, k: 'interrupt' });
        if (state.promptAt != null && t >= state.promptAt)
          out.push({ ...base, k: 'turn', ms: t - state.promptAt });
        if (kind !== 'turn_aborted' && str(obj(payload.error).message))
          out.push({ ...base, k: 'fail' });
        state.promptAt = null;
        return out;
      }
      case 'token_count':
        return tokenCount(obj(payload.info), state, base);
    }
  }
  return [];
}

function tokenCount(
  info: Obj,
  state: CodexState,
  base: { agent: 'codex'; t: number; cwd: string; session: string; subagent: false },
): Rec[] {
  const u = obj(info.total_token_usage);
  const now: [number, number, number, number] = [
    num(u.input_tokens),
    num(u.cached_input_tokens),
    num(u.output_tokens),
    num(u.reasoning_output_tokens),
  ];
  if (now.every((n) => n === 0)) return [];
  const prev = state.total;
  // A total below the last one is a new thread or a reset: count it whole.
  const reset = !prev || now.some((n, i) => n < prev[i]);
  const delta = now.map((n, i) => (reset ? n : n - prev![i]));
  state.total = now;
  if (delta.every((n) => n === 0)) return [];
  const [input, cached, output, reasoning] = delta;
  return [
    {
      ...base,
      k: 'resp',
      id: null,
      model: state.model ?? 'unknown',
      usage: {
        input: Math.max(0, input - cached),
        cacheRead: cached,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        output,
        reasoning,
        webSearches: 0,
      },
    },
  ];
}
