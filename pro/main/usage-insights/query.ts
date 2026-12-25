import { matchProjectPath } from '../integrations/project-scopes';
import { dayOf, dayStart } from './buckets';
import { cacheSavingsOf, costOf, normalizeModel, priceOf, PRICES_CHECKED } from './pricing';
import { timeStats } from './time-stats';
import {
  TURN_SLOTS_MS,
  type AgentKind,
  type Bucket,
  type CacheStats,
  type GlanceResult,
  type ModelSuggestion,
  type InsightsEvent,
  type InsightsQuery,
  type InsightsResult,
  type ModelUse,
  type Totals,
  type Usage,
} from './schema';

/**
 * The Insights answer, summed in the worker
 * so a reply stays small (Performance budget: < 200 KB, never buckets).
 * Pure: buckets, the query, recorded events and the clock in.
 */

const DAY = 86_400_000;
const TOP_SESSIONS = 10;
const TOP_FILES = 15;
const TOP_BRANCHES = 10;
const TOP_OTHER = 8;
const TOP_TOOLS = 30;

/** An MCP tool counts under its server (`mcp__notion__fetch` → `mcp__notion`): one row per server. */
export function toolGroup(name: string): string {
  const m = /^mcp__([^_]+(?:_[^_]+)*?)__/.exec(name);
  return m ? `mcp__${m[1]}` : name;
}

export const zeroTotals = (): Totals => ({
  tokens: 0,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  cost: 0,
  reportedCost: 0,
  unpricedTokens: 0,
  cacheSavings: 0,
  responses: 0,
});

const TOTAL_KEYS = Object.keys(zeroTotals()) as (keyof Totals)[];

/** Add the totals fields only - rows carry other fields beside them. */
function addTotals(into: Totals, from: Totals): void {
  for (const k of TOTAL_KEYS) into[k] += from[k];
}

/** One model's use in one bucket → totals, priced. */
export function totalsOfModel(model: string, use: ModelUse): Totals {
  const usage: Usage = use;
  const tokens = use.input + use.cacheRead + use.cacheWrite5m + use.cacheWrite1h + use.output;
  const normal = costOf(model, usage);
  let cost = 0;
  let unpricedTokens = 0;
  if (normal == null) {
    // No list price: an agent's own bill (OpenCode) is the best figure.
    if (use.reportedCost > 0) cost = use.reportedCost;
    else unpricedTokens = tokens;
  } else {
    const n = Math.max(1, use.responses);
    const fastShare = Math.min(1, use.fast / n);
    const geoShare = Math.min(1, use.geoUs / n);
    const fast = fastShare > 0 ? (costOf(model, usage, { fast: true }) ?? normal) : normal;
    cost = (normal * (1 - fastShare) + fast * fastShare) * (1 + 0.1 * geoShare);
  }
  return {
    tokens,
    input: use.input,
    output: use.output,
    cacheRead: use.cacheRead,
    cacheWrite: use.cacheWrite5m + use.cacheWrite1h,
    reasoning: use.reasoning,
    cost,
    reportedCost: use.reportedCost,
    unpricedTokens,
    cacheSavings: cacheSavingsOf(model, usage),
    responses: use.responses,
  };
}

export function totalsOfBucket(b: Bucket): Totals {
  const t = zeroTotals();
  for (const [model, use] of Object.entries(b.models)) addTotals(t, totalsOfModel(model, use));
  return t;
}

/** The days a period covers, oldest first (`all` starts at the first bucket). */
export function periodDays(
  period: InsightsQuery['period'],
  now: number,
  firstDay: string | null,
): string[] {
  const today = dayStart(dayOf(now));
  const count =
    period === 'today'
      ? 1
      : period === '7d'
        ? 7
        : period === '30d'
          ? 30
          : firstDay
            ? Math.max(1, Math.round((today - dayStart(firstDay)) / DAY) + 1)
            : 1;
  const days: string[] = [];
  // Step by calendar day, not 24 h: a DST change makes one day 23 or 25 h.
  const end = new Date(today);
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(end.getFullYear(), end.getMonth(), end.getDate() - i);
    days.push(dayOf(d.getTime()));
  }
  return days;
}

function previousDays(days: string[]): string[] {
  if (!days.length) return [];
  const first = new Date(dayStart(days[0]));
  return days.map((_, i) =>
    dayOf(
      new Date(first.getFullYear(), first.getMonth(), first.getDate() - days.length + i).getTime(),
    ),
  );
}

export type QueryInput = {
  buckets: Iterable<Bucket>;
  query: InsightsQuery;
  events: InsightsEvent[];
  now: number;
};

/**
 * A bucket's attribution key: its agent session when
 * that is known to be a double0 session's - the conversation tab runs Claude
 * under the double0 session's own id, and every tab's resume record says
 * which agent session it holds (an \`agent\` event) - else the deepest root
 * its folder lies in, else null (Other folders).
 */
export function makeKeyOf(
  query: Pick<InsightsQuery, 'roots' | 'sessionKeys'>,
  events: readonly InsightsEvent[],
): (b: Pick<Bucket, 'cwd' | 'session'>) => string | null {
  const agentKey = new Map<string, string>();
  for (const ev of events) {
    if (ev.e !== 'agent') continue;
    const key = query.sessionKeys[ev.session];
    if (key) agentKey.set(ev.agentSession, key);
  }
  const entries = query.roots.map((r) => ({ projectId: r.key, path: r.path }));
  const byCwd = new Map<string, string | null>();
  return (b) => {
    const mapped = query.sessionKeys[b.session] ?? agentKey.get(b.session);
    if (mapped) return mapped;
    let key = byCwd.get(b.cwd);
    if (key === undefined) {
      key = b.cwd ? matchProjectPath(b.cwd, entries) : null;
      byCwd.set(b.cwd, key);
    }
    return key;
  };
}

export function runQuery({ buckets, query, events, now }: QueryInput): InsightsResult {
  const all = [...buckets];
  const keyOfBucket = makeKeyOf(query, events);
  const include = query.include ? new Set(query.include) : null;
  const included = (b: Bucket): boolean => {
    const key = keyOfBucket(b);
    return include ? key != null && include.has(key) : true;
  };
  const scoped = all.filter(included);
  const firstDay = scoped.reduce<string | null>(
    (min, b) => (!min || b.day < min ? b.day : min),
    null,
  );
  const days = periodDays(query.period, now, firstDay);
  const daySet = new Set(days);
  const prevSet = new Set(query.period === 'all' ? [] : previousDays(days));
  const inPeriod = scoped.filter((b) => daySet.has(b.day));

  const totals = zeroTotals();
  const previous = zeroTotals();
  const byKey = new Map<string, ReturnType<typeof keyRow>>();
  const other = new Map<string, Totals & { cwd: string }>();
  const daily = new Map(
    days.map((d) => [d, { day: d, byAgent: {}, byModel: {} } as InsightsResult['daily'][number]]),
  );
  // One row per model, whichever agents ran it (the same model under two
  // agents read as a duplicate row).
  const models = new Map<string, Totals & { model: string; agents: AgentKind[] }>();
  const subagent = zeroTotals();
  const sessions = new Map<
    string,
    InsightsResult['topSessions'][number] & { tokensByModel: Map<string, number> }
  >();
  const tools: Record<string, number> = {};
  const files = new Map<string, { path: string; key: string | null; count: number }>();
  const branches = new Map<
    string,
    { branch: string; key: string | null; cost: number; tokens: number }
  >();
  const turnHist = TURN_SLOTS_MS.map(() => 0);
  const effort: Record<string, number> = {};
  const promptsByDay = new Map(days.map((d) => [d, 0]));
  let prompts = 0;
  let turns = 0;
  let interrupts = 0;
  let compactions = 0;
  let failures = 0;
  let thinkingMs = 0;

  for (const b of scoped) {
    if (prevSet.has(b.day)) addTotals(previous, totalsOfBucket(b));
  }

  for (const b of inPeriod) {
    const key = keyOfBucket(b);
    const bt = zeroTotals();
    const sessionId = `${b.agent}\u001f${b.session}`;
    let s = sessions.get(sessionId);
    if (!s) {
      s = {
        ...zeroTotals(),
        agent: b.agent,
        session: b.session,
        key,
        cwd: b.cwd,
        first: b.first,
        last: b.last,
        prompts: 0,
        model: '',
        tokensByModel: new Map(),
      };
      sessions.set(sessionId, s);
    }
    s.first = Math.min(s.first, b.first);
    s.last = Math.max(s.last, b.last);
    if (!b.subagent) s.prompts += b.prompts;
    const day = daily.get(b.day)!;
    for (const [model, use] of Object.entries(b.models)) {
      const mt = totalsOfModel(model, use);
      addTotals(bt, mt);
      addTotals((day.byAgent[b.agent] ??= zeroTotals()), mt);
      addTotals((day.byModel[model] ??= zeroTotals()), mt);
      const m = models.get(model) ?? { ...zeroTotals(), model, agents: [] };
      addTotals(m, mt);
      if (!m.agents.includes(b.agent)) m.agents.push(b.agent);
      models.set(model, m);
      s.tokensByModel.set(model, (s.tokensByModel.get(model) ?? 0) + mt.tokens);
    }
    addTotals(totals, bt);
    addTotals(s, bt);
    if (b.subagent) addTotals(subagent, bt);
    if (key != null) {
      const row = byKey.get(key) ?? keyRow(key, days.length);
      addTotals(row, bt);
      row.sessionIds.add(sessionId);
      row.prompts += b.prompts;
      row.spark[days.indexOf(b.day)] += bt.cost;
      byKey.set(key, row);
    } else if (!include) {
      const o = other.get(b.cwd) ?? { ...zeroTotals(), cwd: b.cwd };
      addTotals(o, bt);
      other.set(b.cwd, o);
    }
    prompts += b.prompts;
    promptsByDay.set(b.day, (promptsByDay.get(b.day) ?? 0) + b.prompts);
    turns += b.turns;
    b.turnHist.forEach((n, i) => (turnHist[i] += n));
    interrupts += b.interrupts;
    compactions += b.compactions;
    failures += b.failures;
    thinkingMs += b.thinkingMs;
    for (const [k, n] of Object.entries(b.effort)) effort[k] = (effort[k] ?? 0) + n;
    for (const [k, n] of Object.entries(b.tools)) {
      const name = toolGroup(k);
      tools[name] = (tools[name] ?? 0) + n;
    }
    for (const [path, n] of Object.entries(b.files)) {
      const f = files.get(path) ?? { path, key, count: 0 };
      f.count += n;
      files.set(path, f);
    }
    // A detached checkout says HEAD: no branch to name.
    if (b.branch && b.branch !== 'HEAD') {
      const bk = `${key ?? b.cwd}\u001f${b.branch}`;
      const br = branches.get(bk) ?? { branch: b.branch, key, cost: 0, tokens: 0 };
      br.cost += bt.cost;
      br.tokens += bt.tokens;
      branches.set(bk, br);
    }
  }

  const byCostThenTokens = <T extends Totals>(a: T, b: T): number =>
    b.cost - a.cost || b.tokens - a.tokens;
  const topSessions = [...sessions.values()]
    .sort(byCostThenTokens)
    .slice(0, TOP_SESSIONS)
    .map(({ tokensByModel, ...s }) => ({
      ...s,
      model: [...tokensByModel].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '',
    }));

  return {
    period: query.period,
    days,
    totals,
    previous,
    sessions: [...sessions.values()].filter((s) => s.prompts > 0 || s.responses > 0).length,
    prompts,
    byKey: [...byKey.values()]
      .map(({ sessionIds, ...row }) => ({ ...row, sessions: sessionIds.size }))
      .sort(byCostThenTokens),
    other: [...other.values()].sort(byCostThenTokens).slice(0, TOP_OTHER),
    daily: [...daily.values()],
    models: [...models.values()].sort(byCostThenTokens),
    subagent,
    topSessions,
    activity: {
      tools: Object.fromEntries(
        Object.entries(tools)
          .sort((a, b) => b[1] - a[1])
          .slice(0, TOP_TOOLS),
      ),
      files: [...files.values()].sort((a, b) => b.count - a.count).slice(0, TOP_FILES),
      branches: [...branches.values()]
        .sort((a, b) => b.cost - a.cost || b.tokens - a.tokens)
        .slice(0, TOP_BRANCHES),
      prompts,
      turns,
      turnHist,
      interrupts,
      compactions,
      failures,
      thinkingMs,
      effort,
      promptsByDay: [...promptsByDay].map(([day, n]) => ({ day, prompts: n })),
    },
    fun: funStats(scoped, keyOfBucket, now),
    cache: cacheStats(inPeriod, keyOfBucket, days),
    suggestions: modelSuggestions(inPeriod),
    time: timeStats(events, {
      from: dayStart(days[0]),
      to: now,
      included: (session) => {
        if (!include) return true;
        const key = query.sessionKeys[session];
        return key != null && include.has(key);
      },
    }),
    pricesChecked: PRICES_CHECKED,
  };
}

function keyRow(key: string, days: number) {
  return {
    ...zeroTotals(),
    key,
    sessions: 0,
    sessionIds: new Set<string>(),
    prompts: 0,
    spark: Array.from({ length: days }, () => 0),
  };
}

/** Streaks, records, the year calendar and the hour x weekday heatmap - over all history in scope. */
export function funStats(
  buckets: Bucket[],
  keyOf: (b: Bucket) => string | null,
  now: number,
): InsightsResult['fun'] {
  const perDay = new Map<string, { tokens: number; cost: number }>();
  const perSession = new Map<
    string,
    { agent: AgentKind; session: string; key: string | null; ms: number }
  >();
  const heatmap = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
  for (const b of buckets) {
    const t = totalsOfBucket(b);
    const d = perDay.get(b.day) ?? { tokens: 0, cost: 0 };
    d.tokens += t.tokens;
    d.cost += t.cost;
    perDay.set(b.day, d);
    const sk = `${b.agent}\u001f${b.session}`;
    // Longest = the most agent working time (summed turns), not first to
    // last line: a session resumed weeks later is not a long one.
    const s = perSession.get(sk) ?? {
      agent: b.agent,
      session: b.session,
      key: keyOf(b),
      ms: 0,
    };
    s.ms += b.turnMs;
    perSession.set(sk, s);
    const weekday = (new Date(dayStart(b.day)).getDay() + 6) % 7;
    b.hours.forEach((n, h) => (heatmap[weekday][h] += n));
  }
  const active = new Set([...perDay].filter(([, v]) => v.tokens > 0).map(([d]) => d));
  const today = dayOf(now);
  const step = (day: string, by: number): string => {
    const d = new Date(dayStart(day));
    return dayOf(new Date(d.getFullYear(), d.getMonth(), d.getDate() + by).getTime());
  };
  // The current streak may end yesterday: today is not over yet.
  let current = 0;
  let cursor = active.has(today) ? today : step(today, -1);
  while (active.has(cursor)) {
    current += 1;
    cursor = step(cursor, -1);
  }
  let longest = 0;
  for (const day of active) {
    if (active.has(step(day, -1))) continue;
    let n = 0;
    let c = day;
    while (active.has(c)) {
      n += 1;
      c = step(c, 1);
    }
    longest = Math.max(longest, n);
  }
  const biggest = [...perDay].sort((a, b) => b[1].tokens - a[1].tokens)[0];
  const longestSession = [...perSession.values()]
    .filter((s) => s.ms > 0)
    .sort((a, b) => b.ms - a.ms)[0];
  const calendar = yearDays(now);
  return {
    currentStreak: current,
    longestStreak: longest,
    activeDays: active.size,
    biggestDay: biggest
      ? { day: biggest[0], tokens: biggest[1].tokens, cost: biggest[1].cost }
      : null,
    longestSession: longestSession
      ? {
          agent: longestSession.agent,
          session: longestSession.session,
          key: longestSession.key,
          ms: longestSession.ms,
        }
      : null,
    calendar: calendar.map((day) => ({ day, tokens: perDay.get(day)?.tokens ?? 0 })),
    heatmap,
  };
}

function yearDays(now: number): string[] {
  const today = new Date(dayStart(dayOf(now)));
  const out: string[] = [];
  for (let i = 364; i >= 0; i--)
    out.push(dayOf(new Date(today.getFullYear(), today.getMonth(), today.getDate() - i).getTime()));
  return out;
}

/** A session's cache writes count as wasteful past this, read back less than twice. */
const WASTE_MIN_WRITES = 200_000;

/**
 * How well the prompt cache paid off in the period: the share of input read
 * from the cache, per day, and the sessions that keep writing it and seldom
 * read it back (restarted or compacted often - each write costs more than
 * plain input).
 */
export function cacheStats(
  buckets: Bucket[],
  keyOf: (b: Bucket) => string | null,
  days: string[],
): CacheStats {
  const rate = (read: number, write: number, input: number): number | null =>
    read + write + input > 0 ? read / (read + write + input) : null;
  const perDay = new Map(days.map((d) => [d, { read: 0, write: 0, input: 0 }]));
  const perSession = new Map<string, CacheStats['wasteful'][number]>();
  let read = 0;
  let write = 0;
  let input = 0;
  for (const b of buckets) {
    const day = perDay.get(b.day);
    const sk = `${b.agent}\u001f${b.session}`;
    const s = perSession.get(sk) ?? {
      agent: b.agent,
      session: b.session,
      key: keyOf(b),
      reads: 0,
      writes: 0,
      writeCost: 0,
    };
    for (const [model, use] of Object.entries(b.models)) {
      const w = use.cacheWrite5m + use.cacheWrite1h;
      read += use.cacheRead;
      write += w;
      input += use.input;
      if (day) {
        day.read += use.cacheRead;
        day.write += w;
        day.input += use.input;
      }
      s.reads += use.cacheRead;
      s.writes += w;
      const p = priceOf(model);
      if (p)
        s.writeCost +=
          (use.cacheWrite5m * Math.max(0, p.cacheWrite5m - p.input) +
            use.cacheWrite1h * Math.max(0, p.cacheWrite1h - p.input)) /
          1_000_000;
    }
    perSession.set(sk, s);
  }
  return {
    hitRate: rate(read, write, input),
    daily: [...perDay].map(([day, d]) => ({ day, hitRate: rate(d.read, d.write, d.input) })),
    wasteful: [...perSession.values()]
      .filter((s) => s.writes >= WASTE_MIN_WRITES && s.reads < s.writes * 2)
      .sort((a, b) => b.writeCost - a.writeCost)
      .slice(0, 5),
  };
}

/** The cheaper model each suggestion prices the same tokens on. */
const SUBAGENT_ALT = 'claude-sonnet-5-5';
const MAIN_ALT = 'claude-opus-5-5';

/**
 * What the period's tokens would have cost on a cheaper model, from the
 * user's own use: subagents on an Opus or Fable model priced on Sonnet 5.5,
 * and main agents on Fable priced on Opus 5.5. Only a saving of a fifth or
 * more is offered. Same tokens assumed - a different model would not use
 * exactly as many; the view says it is an estimate.
 */
export function modelSuggestions(buckets: Bucket[]): ModelSuggestion[] {
  const rows = new Map<string, ModelSuggestion>();
  for (const b of buckets) {
    for (const [model, use] of Object.entries(b.models)) {
      const id = normalizeModel(model);
      const kind = b.subagent
        ? /^claude-(opus|fable|mythos)-/.test(id)
          ? 'subagents'
          : null
        : /^claude-(fable|mythos)-/.test(id)
          ? 'main'
          : null;
      if (!kind) continue;
      const alt = kind === 'subagents' ? SUBAGENT_ALT : MAIN_ALT;
      const cost = costOf(model, use);
      const altCost = costOf(alt, use);
      if (cost == null || altCost == null) continue;
      const k = `${kind}\u001f${model}`;
      const row = rows.get(k) ?? { kind, model, alt, cost: 0, altCost: 0, tokens: 0 };
      row.cost += cost;
      row.altCost += altCost;
      row.tokens += use.input + use.cacheRead + use.cacheWrite5m + use.cacheWrite1h + use.output;
      rows.set(k, row);
    }
  }
  return [...rows.values()]
    .filter((r) => r.cost > 0 && r.altCost <= r.cost * 0.8)
    .sort((a, b) => b.cost - b.altCost - (a.cost - a.altCost));
}

/** Monday of the week `t` falls in (local), `YYYY-MM-DD`. */
export function weekStartOf(t: number): string {
  const d = new Date(dayStart(dayOf(t)));
  const back = (d.getDay() + 6) % 7;
  return dayOf(new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime());
}

/**
 * The small answer the sidebar, status bar, budgets and the weekly summary
 * read: per double0 session, today, this week per key, last week's headline.
 */
export function runGlance({ buckets, query, events, now }: QueryInput): GlanceResult {
  const keyOf = makeKeyOf(query, events);
  const sessionOfKey = new Map(Object.entries(query.sessionKeys).map(([id, key]) => [key, id]));
  const today = dayOf(now);
  const weekStart = weekStartOf(now);
  const ws = new Date(dayStart(weekStart));
  const lastStart = dayOf(new Date(ws.getFullYear(), ws.getMonth(), ws.getDate() - 7).getTime());
  const sessions: GlanceResult['sessions'] = {};
  const week: Record<string, number> = {};
  const todayTotals = { cost: 0, tokens: 0 };
  const last = { cost: 0, tokens: 0 };
  const lastByKey = new Map<string, number>();
  const lastBySession = new Map<string, number>();
  for (const b of buckets) {
    const t = totalsOfBucket(b);
    const key = keyOf(b);
    const sid = key ? sessionOfKey.get(key) : undefined;
    if (sid) {
      const s = (sessions[sid] ??= { cost: 0, tokens: 0, today: 0 });
      s.cost += t.cost;
      s.tokens += t.tokens;
      if (b.day === today) s.today += t.cost;
    }
    if (b.day === today) {
      todayTotals.cost += t.cost;
      todayTotals.tokens += t.tokens;
    }
    if (b.day >= weekStart && key) week[key] = (week[key] ?? 0) + t.cost;
    if (b.day >= lastStart && b.day < weekStart) {
      last.cost += t.cost;
      last.tokens += t.tokens;
      if (key) lastByKey.set(key, (lastByKey.get(key) ?? 0) + t.cost);
      if (sid) lastBySession.set(key!, (lastBySession.get(key!) ?? 0) + t.cost);
    }
  }
  const top = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1])[0] ?? null;
  const topKey = top(lastByKey);
  const topSession = top(lastBySession);
  return {
    sessions,
    today: todayTotals,
    week,
    weekStart,
    lastWeek: {
      start: lastStart,
      cost: last.cost,
      tokens: last.tokens,
      topKey: topKey?.[0] ?? null,
      topKeyCost: topKey?.[1] ?? 0,
      topSessionKey: topSession?.[0] ?? null,
      topSessionCost: topSession?.[1] ?? 0,
    },
  };
}
