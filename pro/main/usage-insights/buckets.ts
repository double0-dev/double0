import {
  TURN_SLOTS_MS,
  ZERO_USAGE,
  type AgentKind,
  type Bucket,
  type ModelUse,
  type Rec,
  type RespRec,
  type Usage,
} from './schema';

/**
 * The index's day buckets and the response dedup
 * (The logs › Claude Code): a response counts once per id, across files, and
 * a later entry of the same response raises its figures to the largest seen
 * (the last entry carries the real `output_tokens`). Pure, serialisable.
 */

const USAGE_KEYS = Object.keys(ZERO_USAGE) as (keyof Usage)[];
/** Responses whose figures may still grow (a response split across reads). */
const OPEN_LIMIT = 4000;
/** Edited files kept per bucket. */
const FILES_LIMIT = 200;

/** Local calendar day of an instant, `YYYY-MM-DD`. */
export function dayOf(t: number): string {
  const d = new Date(t);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

export const bucketKey = (r: {
  t: number;
  agent: AgentKind;
  cwd: string;
  session: string;
  subagent: boolean;
}): string =>
  `${dayOf(r.t)}\u001f${r.agent}\u001f${r.cwd}\u001f${r.session}\u001f${r.subagent ? 1 : 0}`;

const emptyModel = (): ModelUse => ({
  ...ZERO_USAGE,
  responses: 0,
  reportedCost: 0,
  fast: 0,
  geoUs: 0,
});

function emptyBucket(r: Rec): Bucket {
  return {
    day: dayOf(r.t),
    agent: r.agent,
    cwd: r.cwd,
    session: r.session,
    subagent: r.subagent,
    models: {},
    prompts: 0,
    interrupts: 0,
    compactions: 0,
    failures: 0,
    turns: 0,
    turnMs: 0,
    turnHist: TURN_SLOTS_MS.map(() => 0),
    thinkingMs: 0,
    hours: Array.from({ length: 24 }, () => 0),
    tools: {},
    files: {},
    effort: {},
    branch: null,
    first: r.t,
    last: r.t,
  };
}

type Open = { key: string; model: string; usage: Usage; source: string };

export type BucketStoreState = {
  buckets: Bucket[];
  seen: string[];
  open: [string, Open][];
};

export class BucketStore {
  readonly buckets = new Map<string, Bucket>();
  private readonly seen = new Set<string>();
  private readonly open = new Map<string, Open>();

  static from(state: BucketStoreState | null): BucketStore {
    const store = new BucketStore();
    if (!state) return store;
    for (const b of state.buckets) store.buckets.set(bucketKey({ ...b, t: dayStart(b.day) }), b);
    for (const id of state.seen) store.seen.add(id);
    for (const [id, o] of state.open) store.open.set(id, o);
    return store;
  }

  toState(): BucketStoreState {
    return { buckets: [...this.buckets.values()], seen: [...this.seen], open: [...this.open] };
  }

  private bucket(r: Rec): Bucket {
    const key = bucketKey(r);
    let b = this.buckets.get(key);
    if (!b) {
      b = emptyBucket(r);
      this.buckets.set(key, b);
    }
    b.first = Math.min(b.first, r.t);
    b.last = Math.max(b.last, r.t);
    return b;
  }

  /** Add one record read from `source` (the file it came from). */
  add(r: Rec, source: string): void {
    if (r.k === 'resp') return this.addResponse(r, source);
    const b = this.bucket(r);
    switch (r.k) {
      case 'prompt':
        b.prompts += 1;
        return;
      case 'interrupt':
        b.interrupts += 1;
        return;
      case 'compact':
        b.compactions += 1;
        return;
      case 'fail':
        b.failures += 1;
        return;
      case 'turn': {
        b.turns += 1;
        b.turnMs += r.ms;
        b.turnHist[TURN_SLOTS_MS.findIndex((max) => r.ms < max)] += 1;
        return;
      }
      case 'tools':
        addTools(b, r.tools, r.files);
        return;
    }
  }

  private addResponse(r: RespRec, source: string): void {
    if (r.id && this.seen.has(r.id)) {
      const o = this.open.get(r.id);
      if (!o) return;
      const b = this.buckets.get(o.key);
      if (!b) return;
      // The same response again: raise its figures to the largest seen.
      const use = b.models[o.model];
      if (use) {
        for (const k of USAGE_KEYS) {
          const next = Math.max(o.usage[k], r.usage[k]);
          use[k] += next - o.usage[k];
          o.usage[k] = next;
        }
      }
      // Its other content blocks (tool calls) count - but not a copy of the
      // whole response in another file (a subagent's transcript).
      if (o.source === source) addTools(b, r.tools ?? {}, r.files ?? []);
      return;
    }
    const b = this.bucket(r);
    const use = (b.models[r.model] ??= emptyModel());
    for (const k of USAGE_KEYS) use[k] += r.usage[k];
    use.responses += 1;
    if (r.cost) use.reportedCost += r.cost;
    if (r.fast) use.fast += 1;
    if (r.geoUs) use.geoUs += 1;
    b.hours[new Date(r.t).getHours()] += 1;
    if (r.thinkingMs) b.thinkingMs += r.thinkingMs;
    if (r.effort) b.effort[r.effort] = (b.effort[r.effort] ?? 0) + 1;
    if (r.branch) b.branch = r.branch;
    addTools(b, r.tools ?? {}, r.files ?? []);
    if (r.id) {
      this.seen.add(r.id);
      this.open.set(r.id, { key: bucketKey(r), model: r.model, usage: { ...r.usage }, source });
      if (this.open.size > OPEN_LIMIT) {
        const oldest = this.open.keys().next().value;
        if (oldest !== undefined) this.open.delete(oldest);
      }
    }
  }

  /** Drop every bucket of these agent sessions (OpenCode re-reads a session whole). */
  removeSessions(agent: AgentKind, sessions: ReadonlySet<string>): void {
    for (const [key, b] of this.buckets) {
      if (b.agent === agent && sessions.has(b.session)) this.buckets.delete(key);
    }
  }
}

function addTools(b: Bucket, tools: Record<string, number>, files: string[]): void {
  for (const [name, n] of Object.entries(tools)) b.tools[name] = (b.tools[name] ?? 0) + n;
  for (const f of files) {
    if (f in b.files || Object.keys(b.files).length < FILES_LIMIT)
      b.files[f] = (b.files[f] ?? 0) + 1;
  }
}

/** Local midnight of a `YYYY-MM-DD` day (epoch ms). */
export function dayStart(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}
