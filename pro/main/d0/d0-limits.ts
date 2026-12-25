/**
 * The `d0` rate limits,
 * enforced in main per terminal: an agent stuck in a loop, or a
 * script it wrote, must not flood the project with rows or the user with
 * notifications. Token buckets - each starts full and refills evenly - and
 * the caps a request is checked against. Pure, over an injected clock.
 */

/** A bucket: `capacity` tokens, refilled to full over `perMs`. */
export type BucketRule = { capacity: number; perMs: number };

/** What each kind of request costs, per terminal. */
export const D0_LIMITS = {
  /** Every request but the browser's (it paces itself: each command waits on a page). */
  request: { capacity: 60, perMs: 60_000 },
  /** Tier 3 writes: add / remove / run, tasks add / move. */
  write: { capacity: 20, perMs: 60_000 },
  /**
   * Removes, on top of the write limit: a removed command's Undo must stay
   * within reach of the user's list, so an agent cannot bury it under
   * dozens more.
   */
  remove: { capacity: 5, perMs: 60_000 },
  /** `d0 notify`. */
  notify: { capacity: 1, perMs: 20_000 },
} as const satisfies Record<string, BucketRule>;

export type LimitKind = keyof typeof D0_LIMITS;

/** The caps a write is checked against. */
export const D0_CAPS = {
  commandsPerProject: 200,
  /** Bytes of one saved command. */
  commandBytes: 4096,
  /** Characters of a command's name (the column). */
  nameChars: 256,
  /** Characters of a `d0 notify` text. */
  notifyChars: 200,
  /** `d0 tab new` tabs of a session whose shell still runs. */
  liveTabsPerSession: 8,
  /** Characters kept of each `d0 tab new` tab's output (ANSI stripped). */
  tabRingChars: 256 * 1024,
  /** Characters of one `d0 tab output` answer. */
  tabOutputChars: 64 * 1024,
  /** Characters of a tab's title. */
  tabTitleChars: 64,
  /** Characters of a task's title (the column). */
  taskTitleChars: 256,
  /** Characters of a task's description. */
  taskDescriptionChars: 8000,
  /**
   * Cards agents added that the user has not taken up (edited, started), not
   * archived, on one board: past it `d0 tasks add` waits for the user.
   */
  agentTasksPerBoard: 100,
  /** `d0 session new` per project in an hour. */
  sessionsPerProjectHour: 5,
  /** Sessions a session started through `d0` that are not archived. */
  liveChildrenPerParent: 3,
  /** Characters of a `d0 session new` prompt or a `d0 session send` text. */
  sessionTextChars: 8000,
  /** Characters of `d0 session new`'s branch (a session label's cap). */
  branchChars: 64,
} as const;

export type LimitVerdict = { ok: true } | { ok: false; kind: LimitKind; retryInMs: number };

type Bucket = { tokens: number; at: number };

/** Buckets not touched for this long are dropped (they would be full again). */
const IDLE_DROP_MS = 10 * 60_000;

export function createLimiter(
  opts: { now?: () => number; rules?: Partial<Record<LimitKind, BucketRule>> } = {},
): {
  /** Take one token of each kind (all or nothing): the first empty bucket refuses. */
  take: (key: string, kinds: readonly LimitKind[]) => LimitVerdict;
  /** Buckets held (tests). */
  size: () => number;
} {
  const now = opts.now ?? Date.now;
  const rules: Record<LimitKind, BucketRule> = { ...D0_LIMITS, ...opts.rules };
  const buckets = new Map<string, Bucket>();
  let lastSweep = now();

  const level = (key: string, kind: LimitKind, t: number): Bucket => {
    const rule = rules[kind];
    const id = `${kind}\0${key}`;
    const b = buckets.get(id) ?? { tokens: rule.capacity, at: t };
    const refill = ((t - b.at) / rule.perMs) * rule.capacity;
    const next = { tokens: Math.min(rule.capacity, b.tokens + refill), at: t };
    buckets.set(id, next);
    return next;
  };

  return {
    take(key, kinds) {
      const t = now();
      if (t - lastSweep > IDLE_DROP_MS) {
        for (const [id, b] of buckets) if (t - b.at > IDLE_DROP_MS) buckets.delete(id);
        lastSweep = t;
      }
      const levels = kinds.map((kind) => [kind, level(key, kind, t)] as const);
      for (const [kind, b] of levels) {
        if (b.tokens < 1) {
          const rule = rules[kind];
          return {
            ok: false,
            kind,
            retryInMs: Math.ceil(((1 - b.tokens) * rule.perMs) / rule.capacity),
          };
        }
      }
      for (const [, b] of levels) b.tokens -= 1;
      return { ok: true };
    },
    size: () => buckets.size,
  };
}

/** The line a refusal prints (exit 2): which limit, and when to try again. */
export function limitLine(v: Extract<LimitVerdict, { ok: false }>): string {
  const secs = Math.max(1, Math.ceil(v.retryInMs / 1000));
  const what =
    v.kind === 'request'
      ? `more than ${D0_LIMITS.request.capacity} d0 requests a minute from this terminal`
      : v.kind === 'write'
        ? `more than ${D0_LIMITS.write.capacity} changes a minute from this terminal`
        : v.kind === 'remove'
          ? `more than ${D0_LIMITS.remove.capacity} removes a minute from this terminal`
          : 'one notification every 20 seconds';
  return `slow down: ${what} - try again in ${secs} s`;
}
