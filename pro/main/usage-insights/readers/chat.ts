import type { Rec } from '../schema';

/**
 * A double0 chat session's chunk log (`<userData>/agent-chats/<sid>/chunks.jsonl`,
 * pro/main/agent-chat/chat-log.ts) → usage records. An ACP agent reports no
 * tokens, only a running session cost (`usage_update.cost`, cumulative, in
 * the `double0.usage` chunk): the reader counts its change, in USD only - a
 * cost in another unit (credits) is left out. Each run start is a prompt.
 * The session id IS the double0 session's, so attribution needs no folder.
 * Read leniently, never throw.
 */
export type ChatState = { cost: number | null };

export const emptyChatState = (): ChatState => ({ cost: null });

export function chatLineWanted(line: string): boolean {
  return line.includes('"double0.usage"') || line.includes('"RUN_STARTED"');
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};

export function readChatLine(line: string, session: string, state: ChatState): Rec[] {
  if (!chatLineWanted(line)) return [];
  let d: Obj;
  try {
    d = obj(JSON.parse(line));
  } catch {
    return [];
  }
  const t = typeof d.timestamp === 'number' ? d.timestamp : NaN;
  if (!Number.isFinite(t)) return [];
  const base = { agent: 'chat' as const, t, cwd: '', session, subagent: false };
  if (d.type === 'RUN_STARTED') return [{ ...base, k: 'prompt' }];
  if (d.type !== 'CUSTOM' || d.name !== 'double0.usage') return [];
  const cost = obj(obj(d.value).cost);
  const amount = typeof cost.amount === 'number' ? cost.amount : null;
  if (amount == null || String(cost.currency ?? '').toUpperCase() !== 'USD') return [];
  const prev = state.cost;
  state.cost = amount;
  // A total below the last one is a new agent process: count it whole.
  const delta = prev == null || amount < prev ? amount : amount - prev;
  if (delta <= 0) return [];
  return [
    {
      ...base,
      k: 'resp',
      id: null,
      model: 'chat',
      usage: {
        input: 0,
        cacheRead: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        output: 0,
        reasoning: 0,
        webSearches: 0,
      },
      cost: delta,
    },
  ];
}
