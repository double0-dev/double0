/**
 * Usage insights: the shapes shared by
 * the readers, the bucket store, the worker, main and the renderer. Pure types
 * and constants - imported by the worker, so never Electron.
 */

/** `chat`: a double0 chat session (ACP), which reports a running cost and no tokens. */
export type AgentKind = 'claude' | 'codex' | 'opencode' | 'chat';

/**
 * One response's tokens in the shared schema every reader normalises to.
 * `input` is uncached input only; `output` includes
 * reasoning / thinking, which `reasoning` details and is never added on top.
 */
export type Usage = {
  input: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  output: number;
  reasoning: number;
  webSearches: number;
};

export const ZERO_USAGE: Usage = {
  input: 0,
  cacheRead: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  output: 0,
  reasoning: 0,
  webSearches: 0,
};

/** Where a record came from: an agent session, its folder and the moment. */
type RecBase = {
  agent: AgentKind;
  /** Epoch ms. */
  t: number;
  cwd: string;
  /** The agent's session id (a subagent's parent session for Claude). */
  session: string;
  subagent: boolean;
};

/** One API response. */
export type RespRec = RecBase & {
  k: 'resp';
  /** Dedup key (Claude `requestId`); null = count as is. */
  id: string | null;
  model: string;
  usage: Usage;
  /** Price modifiers the log reports (Claude `usage.speed`, `inference_geo`). */
  fast?: boolean;
  geoUs?: boolean;
  /** Cost the agent itself reported (OpenCode), when > 0. */
  cost?: number;
  branch?: string | null;
  effort?: string | null;
  thinkingMs?: number;
  /** Tool calls in this response, by tool name. */
  tools?: Record<string, number>;
  /** Files an edit tool in this response changed. */
  files?: string[];
};

/** Something the user did or the turn did, counted per bucket. */
export type EventRec = RecBase & {
  k: 'prompt' | 'interrupt' | 'compact' | 'fail';
};

/** A turn that ended, with how long it took. */
export type TurnRec = RecBase & { k: 'turn'; ms: number };

/** Tool calls logged apart from a response (Codex, OpenCode parts). */
export type ToolRec = RecBase & { k: 'tools'; tools: Record<string, number>; files: string[] };

export type Rec = RespRec | EventRec | TurnRec | ToolRec;

/** Turn length slots (upper bounds, ms): the histogram in every bucket. */
export const TURN_SLOTS_MS = [
  5_000,
  15_000,
  30_000,
  60_000,
  120_000,
  300_000,
  600_000,
  1_200_000,
  2_400_000,
  5_400_000,
  10_800_000,
  Infinity,
] as const;

export type ModelUse = Usage & {
  responses: number;
  /** Cost the agent reported itself (OpenCode), summed. */
  reportedCost: number;
  /** Responses priced at fast mode / US-only inference. */
  fast: number;
  geoUs: number;
};

/**
 * One day of one agent session in one folder. Token
 * use is per model inside it; everything else is the session-day's.
 */
export type Bucket = {
  day: string;
  agent: AgentKind;
  cwd: string;
  session: string;
  subagent: boolean;
  models: Record<string, ModelUse>;
  prompts: number;
  interrupts: number;
  compactions: number;
  failures: number;
  turns: number;
  turnMs: number;
  turnHist: number[];
  thinkingMs: number;
  /** Responses per local hour (0-23). */
  hours: number[];
  tools: Record<string, number>;
  files: Record<string, number>;
  effort: Record<string, number>;
  /** The branch last seen (Claude `gitBranch`). */
  branch: string | null;
  first: number;
  last: number;
};

/** A folder the renderer attributes usage to. */
export type InsightsRoot = { key: string; path: string };

export type InsightsPeriod = 'today' | '7d' | '30d' | 'all';

export type InsightsQuery = {
  roots: InsightsRoot[];
  /** Keys to include; null = every root plus Other folders. */
  include: string[] | null;
  period: InsightsPeriod;
  /** double0 session id → the key its time and limit events count under. */
  sessionKeys: Record<string, string>;
};

/** What main records from now on, one NDJSON line each. */
export type InsightsEvent =
  | { t: number; e: 'status'; session: string; status: string }
  | { t: number; e: 'app'; state: 'start' | 'quit' }
  | { t: number; e: 'deleted'; session: string }
  /** An agent's conversation belongs to a double0 session (a tab's resume record). */
  | { t: number; e: 'agent'; agent: AgentKind; agentSession: string; session: string }
  /** Where a new session's worktree started: its outcomes count from here. */
  | { t: number; e: 'base'; session: string; sha: string; branch: string | null }
  | {
      t: number;
      e: 'limit';
      account: string;
      label: string;
      window: string;
      windowLabel: string;
      percent: number;
      resetsAt: number | null;
    };

/** Token and cost totals, the unit every row of the answer carries. */
export type Totals = {
  tokens: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  /** API-equivalent cost of the priced part (USD). */
  cost: number;
  /** Cost the agents reported themselves (OpenCode, USD). */
  reportedCost: number;
  /** Tokens of models with no price - shown as "no price", never $0. */
  unpricedTokens: number;
  /** What cache reads saved against full input price (USD). */
  cacheSavings: number;
  responses: number;
};

export type KeyRow = Totals & {
  key: string;
  sessions: number;
  prompts: number;
  /** Cost per day over the period, oldest first. */
  spark: number[];
};

export type OtherRow = Totals & { cwd: string };

export type DayRow = {
  day: string;
  byAgent: Record<string, Totals>;
  byModel: Record<string, Totals>;
};

export type SessionRow = Totals & {
  agent: AgentKind;
  session: string;
  key: string | null;
  cwd: string;
  first: number;
  last: number;
  prompts: number;
  model: string;
};

export type ActivityStats = {
  tools: Record<string, number>;
  files: { path: string; key: string | null; count: number }[];
  branches: { branch: string; key: string | null; cost: number; tokens: number }[];
  prompts: number;
  turns: number;
  turnHist: number[];
  interrupts: number;
  compactions: number;
  failures: number;
  thinkingMs: number;
  effort: Record<string, number>;
  /** Prompts per day over the period. */
  promptsByDay: { day: string; prompts: number }[];
};

export type FunStats = {
  currentStreak: number;
  longestStreak: number;
  activeDays: number;
  biggestDay: { day: string; tokens: number; cost: number } | null;
  longestSession: { agent: AgentKind; session: string; key: string | null; ms: number } | null;
  /** The last 365 days, oldest first: tokens per day. */
  calendar: { day: string; tokens: number }[];
  /** [weekday 0 = Monday][hour]: responses. */
  heatmap: number[][];
};

export type TimeStats = {
  /** First day anything was recorded (null = nothing yet). */
  since: number | null;
  workingMs: number;
  waitingMs: number;
  /** Median ms from "needs you" to working again. */
  medianResponseMs: number | null;
  responses: number;
  peakParallel: number;
  peakParallelAt: number | null;
  limits: {
    account: string;
    label: string;
    window: string;
    points: { t: number; percent: number }[];
    hits: number;
  }[];
};

export type InsightsResult = {
  period: InsightsPeriod;
  days: string[];
  totals: Totals;
  previous: Totals;
  sessions: number;
  prompts: number;
  byKey: KeyRow[];
  other: OtherRow[];
  daily: DayRow[];
  models: (Totals & { model: string; agents: AgentKind[] })[];
  subagent: Totals;
  topSessions: SessionRow[];
  activity: ActivityStats;
  fun: FunStats;
  time: TimeStats;
  /** Date the price table was checked (YYYY-MM-DD). */
  pricesChecked: string;
  cache: CacheStats;
  suggestions: ModelSuggestion[];
};

/** How well the prompt cache paid off (2026-12-02). */
export type CacheStats = {
  /** Cache reads over everything read as input (uncached + written + read). */
  hitRate: number | null;
  daily: { day: string; hitRate: number | null }[];
  /** Sessions that keep paying for cache writes they rarely read back. */
  wasteful: {
    agent: AgentKind;
    session: string;
    key: string | null;
    reads: number;
    writes: number;
    /** What the writes cost above plain input (USD). */
    writeCost: number;
  }[];
};

/** What the same tokens would have cost on another model (priced from the user's own use). */
export type ModelSuggestion = {
  kind: 'subagents' | 'main';
  model: string;
  alt: string;
  cost: number;
  altCost: number;
  tokens: number;
};

/** The small, frequent answer for the sidebar, status bar, budgets and the weekly summary. */
export type GlanceResult = {
  /** double0 session id → its API-equivalent cost, all time and today. */
  sessions: Record<string, { cost: number; tokens: number; today: number }>;
  today: { cost: number; tokens: number };
  /** Attribution key → cost this calendar week (Monday on). */
  week: Record<string, number>;
  weekStart: string;
  /** The week before this one, for the Monday summary. */
  lastWeek: {
    start: string;
    cost: number;
    tokens: number;
    topKey: string | null;
    topKeyCost: number;
    topSessionKey: string | null;
    topSessionCost: number;
  };
};

export type IndexStatus = {
  state: 'idle' | 'indexing' | 'error';
  /** Files done / total in the pass running now. */
  done: number;
  total: number;
  lastIndexed: number | null;
  folders: string[];
  error: string | null;
};
