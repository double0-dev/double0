/**
 * The automations engine's memory:
 * which status changes and pipeline results are events, which rules
 * they fire, and the loop guards - one firing per transition, at most
 * `RATE_PER_HOUR` an hour per rule and session, and never a rule fired by a
 * turn that rule's own send started. Pure over the clock handed in to each
 * call; the Electron side (automations.ts) feeds it rows, ticks and
 * pipeline snapshots and runs what it returns.
 */
import { rulesFor, type Rule, type RuleRow } from './rules-model';

/** Firings a rule may make per session in an hour. */
export const RATE_PER_HOUR = 3;
const HOUR_MS = 60 * 60_000;
/** A rule's send that the agent never took up stops guarding after this. */
export const KICK_START_MS = 60_000;
/**
 * After the turn a rule's send started ends, what follows from it still
 * counts as that turn's: the CI run its push started is created a little
 * after (the push is the turn's last step).
 */
export const KICK_TAIL_MS = 10 * 60_000;

export type SessionRow = { id: string; projectId: string; status: string };

/** A pipeline as the engine reads it (pro/main/pipelines/types.ts › PipelineSummary). */
export type PipelineLite = {
  id: string;
  number: string;
  ref: string;
  sha: string;
  status: string;
  createdAt: string;
  durationSec?: number | null;
  /**
   * The repository the run's code came from, when it is not the project's
   * own (a pull request from a fork, a merge request from another project) -
   * its log is a stranger's text and never goes to an agent unattended.
   */
  fromFork?: boolean;
};

/** A failure older than this (from its end) is old news. */
export const STALE_FAILURE_MS = 60 * 60_000;
const MAX_RUNS_PER_FOLDER = 200;
const MAX_FOLDERS = 64;

export type Cause =
  | { kind: 'finished' }
  | { kind: 'waiting'; minutes: number }
  | { kind: 'pipeline'; pipeline: PipelineLite };

export type Firing = {
  rule: Rule;
  sessionId: string;
  projectId: string;
  cause: Cause;
  /** When the event happened (a status change, a pipeline's creation). */
  at: number;
};

/** What `admit` says about a firing. */
export type Admission = 'ok' | 'rate' | 'loop';

type Episode = { since: number; fired: Set<string> };
type Kick = { ruleId: string; at: number; seenActive: boolean; endedAt: number | null };

const BUSY = 'active';

export function createAutomationEngine() {
  const statuses = new Map<string, SessionRow>();
  /** Sessions waiting on the user now, since when, and which rules fired for this wait. */
  const waits = new Map<string, Episode>();
  /** Turns rules' sends started, per session. */
  const kicks = new Map<string, Kick[]>();
  /** When each rule fired for each session (the hour's count). */
  const fired = new Map<string, number[]>();
  /** Per CI folder: the pipelines seen and their last status; absent = not seen yet. */
  const pipelinesSeen = new Map<string, Map<string, string>>();

  const key = (ruleId: string, sessionId: string): string => `${ruleId}\0${sessionId}`;

  const trackKicks = (row: SessionRow, now: number): void => {
    const list = kicks.get(row.id);
    if (!list) return;
    for (const k of list) {
      if (k.endedAt != null) continue;
      if (row.status === BUSY) k.seenActive = true;
      else if (k.seenActive) k.endedAt = now;
    }
  };

  return {
    /** The statuses at start: a baseline, never an event. */
    seed(rows: readonly SessionRow[], now: number): void {
      for (const row of rows) {
        statuses.set(row.id, row);
        if (row.status === 'needs-input') waits.set(row.id, { since: now, fired: new Set() });
      }
    },

    /** Firings an hour back read from the activity log (the count outlives a restart). */
    seedFired(entries: readonly { ruleId: string; sessionId: string; at: number }[]): void {
      for (const e of entries) {
        const k = key(e.ruleId, e.sessionId);
        fired.set(k, [...(fired.get(k) ?? []), e.at]);
      }
    },

    /**
     * A session row changed. A turn that ends (working to idle or finished)
     * fires the project's `session-finished` rules; a new wait starts the
     * clock for `session-waiting` ones (see `tick`). The first sight of a
     * session is a baseline. One firing per transition: a row update that
     * keeps the status (a rename) is no event.
     */
    onSession(row: SessionRow, rules: readonly RuleRow[], now: number): Firing[] {
      const prev = statuses.get(row.id);
      statuses.set(row.id, row);
      trackKicks(row, now);
      if (!prev || prev.status === row.status) return [];
      if (row.status === 'needs-input') waits.set(row.id, { since: now, fired: new Set() });
      else waits.delete(row.id);
      if (row.status === 'archived') return [];
      const ended = prev.status === BUSY && (row.status === 'idle' || row.status === 'finished');
      if (!ended) return [];
      return rulesFor('session-finished', rules).map((rule) => ({
        rule,
        sessionId: row.id,
        projectId: row.projectId,
        cause: { kind: 'finished' },
        at: now,
      }));
    },

    /**
     * A status main put back itself (the stale-session sweep, a launch
     * reconcile) or one that came of the session's terminals ending (a tab
     * closed, Stop all): the new baseline, never an event.
     */
    rebase(row: SessionRow, now: number): void {
      statuses.set(row.id, row);
      trackKicks(row, now);
      if (row.status === 'needs-input') {
        if (!waits.has(row.id)) waits.set(row.id, { since: now, fired: new Set() });
      } else waits.delete(row.id);
    },

    /** The status last seen for a session (undefined before its first sight). */
    statusOf(sessionId: string): string | undefined {
      return statuses.get(sessionId)?.status;
    },

    /** A session row went: forget it. */
    onSessionGone(sessionId: string): void {
      statuses.delete(sessionId);
      waits.delete(sessionId);
      kicks.delete(sessionId);
    },

    /** The projects with a session waiting now (whose rules `tick` needs). */
    waitingProjects(): string[] {
      return [...new Set([...waits.keys()].flatMap((id) => statuses.get(id)?.projectId ?? []))];
    },

    /**
     * The waits that reached a `session-waiting` rule's minutes: each rule
     * once per wait (a new wait - the status left `needs-input` and came
     * back - may fire it again).
     */
    tick(rulesOf: (projectId: string) => readonly RuleRow[], now: number): Firing[] {
      const out: Firing[] = [];
      for (const [sessionId, wait] of waits) {
        const row = statuses.get(sessionId);
        if (!row || row.status !== 'needs-input') continue;
        for (const rule of rulesFor('session-waiting', rulesOf(row.projectId))) {
          const minutes = rule.minutes ?? 0;
          if (wait.fired.has(rule.id) || now - wait.since < minutes * 60_000) continue;
          wait.fired.add(rule.id);
          out.push({
            rule,
            sessionId,
            projectId: row.projectId,
            cause: { kind: 'waiting', minutes },
            at: wait.since + minutes * 60_000,
          });
        }
      }
      return out;
    },

    /**
     * Pipelines of one CI folder that newly failed: seen failing for the
     * first time since they were last seen otherwise (a retry that fails
     * again counts again). The folder's first snapshot is a baseline - a run
     * that failed before double0 watched is old news - and so is a run that
     * ended more than `STALE_FAILURE_MS` ago (a feed that comes back after a
     * while lists old failures past its last page). Bounded: the runs a
     * folder remembers past its page, and the folders.
     */
    newFailures(folder: string, pipelines: readonly PipelineLite[], now: number): PipelineLite[] {
      const seen = pipelinesSeen.get(folder);
      const next = new Map(pipelines.map((p) => [p.id, p.status] as const));
      // Pipelines past the page keep their last status: a list that shrank
      // must not make one that comes back read as new.
      if (seen)
        for (const [id, status] of seen) {
          if (next.size >= MAX_RUNS_PER_FOLDER) break;
          if (!next.has(id)) next.set(id, status);
        }
      pipelinesSeen.delete(folder);
      pipelinesSeen.set(folder, next);
      while (pipelinesSeen.size > MAX_FOLDERS) {
        const oldest = pipelinesSeen.keys().next().value;
        if (oldest === undefined) break;
        pipelinesSeen.delete(oldest);
      }
      if (!seen) return [];
      return pipelines.filter((p) => {
        if (p.status !== 'failed' || seen.get(p.id) === 'failed') return false;
        const created = Date.parse(p.createdAt);
        if (!Number.isFinite(created)) return false;
        const ended = created + (p.durationSec ?? 0) * 1000;
        return now - ended <= STALE_FAILURE_MS;
      });
    },

    /**
     * The firings a pipeline failure makes for the session at its folder:
     * the project's `pipeline-failed` rules.
     */
    pipelineFirings(
      session: { id: string; projectId: string },
      pipeline: PipelineLite,
      rules: readonly RuleRow[],
    ): Firing[] {
      const at = Date.parse(pipeline.createdAt);
      return rulesFor('pipeline-failed', rules).map((rule) => ({
        rule,
        sessionId: session.id,
        projectId: session.projectId,
        cause: { kind: 'pipeline', pipeline },
        at: Number.isFinite(at) ? at : 0,
      }));
    },

    /**
     * Whether a firing may run now - and, when it may, it is counted. A rule
     * never fires from a turn its own send started (`loop`: the CI run the
     * agent's fix pushed failing again goes to the user, not back to the
     * agent), nor past `RATE_PER_HOUR` for one session (`rate`).
     */
    admit(f: Firing, now: number): Admission {
      for (const k of kicks.get(f.sessionId) ?? []) {
        if (k.ruleId !== f.rule.id) continue;
        const end = k.endedAt ?? (k.seenActive ? Number.POSITIVE_INFINITY : k.at + KICK_START_MS);
        if (f.at >= k.at && f.at <= end + KICK_TAIL_MS) return 'loop';
      }
      const k = key(f.rule.id, f.sessionId);
      const recent = (fired.get(k) ?? []).filter((t) => now - t < HOUR_MS);
      if (recent.length >= RATE_PER_HOUR) {
        fired.set(k, recent);
        return 'rate';
      }
      fired.set(k, [...recent, now]);
      return 'ok';
    },

    /** A rule's send started a turn in `sessionId` (the loop guard reads it). */
    noteKick(ruleId: string, sessionId: string, now: number): void {
      const list = (kicks.get(sessionId) ?? []).filter(
        (k) => k.endedAt == null || now - k.endedAt < HOUR_MS,
      );
      list.push({ ruleId, at: now, seenActive: false, endedAt: null });
      kicks.set(sessionId, list);
    },
  };
}

export type AutomationEngine = ReturnType<typeof createAutomationEngine>;
