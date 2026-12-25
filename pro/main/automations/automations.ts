/**
 * The automations engine at work:
 * fed session rows (`onSessionRowChanged`), a tick, and the CI
 * snapshots main already fetches for the windows; it fires the user's rules
 * through the same action layer `d0` uses, as `rule:<id>`, and logs every
 * run in the activity list. The rows are written by windows (a terminal
 * session's status is the window's verdict) and the CI feeds run while a
 * window shows the project, so rules fire only while double0 has a window
 * open - Settings says so. Electron-free: every effect comes in as a dep.
 */
import { createKeyedQueue } from '../d0/d0-locks';
import type { D0ActivityEntry, D0ActivityInput } from '../d0/d0-activity';
import { isActionError, runnableCommandById, type D0Db } from '../d0/actions/commands';
import {
  liveSessionStatuses,
  rulesOfProject,
  sessionPlace,
  sessionsAtFolder,
  type SessionPlace,
} from '../d0/actions/automations';
import { createAutomationEngine, type Admission, type Firing, type PipelineLite } from './engine';
import type { RuleRow } from './rules-model';
import { hasHidden } from '../d0/d0-text';

/** How often the waiting rules are checked. */
export const TICK_MS = 30_000;
/** Failed jobs whose logs one send carries, at most (the ship flow's cap). */
export const CI_LOG_JOBS = 3;
/**
 * A turn that ends this soon after one of the session's terminals ended (a
 * tab closed, Stop all, a shell that exited) is that ending, not a turn the
 * agent finished: no rule fires for it.
 */
export const TERMINAL_END_GRACE_MS = 5_000;

/** A pipeline as a CI snapshot carries it, with its jobs. */
export type PipelineWithJobs = PipelineLite & {
  stages?: { jobs?: { id: string; name: string; status: string }[] }[];
};

/** What a window says to a run in the session's dock. */
export type RuleDockRun =
  | { ptyId: string; already: boolean }
  | { error: string; code?: 1 | 2 | 3 }
  /** No window shows the session (main starts the shell itself). */
  | null
  /** A window was asked and never said: the run may have started. */
  | 'unknown';

export type CiLogSend = {
  pipeline: string;
  ref: string;
  sha: string;
  jobs: { job: string; log: string; truncated: boolean }[];
};

export type AutomationDeps = {
  db: () => Promise<D0Db>;
  now: () => number;
  log: (input: D0ActivityInput) => void;
  /** The activity log's entries (the hour's count outlives a restart). */
  entries: () => readonly D0ActivityEntry[];
  /** Run a saved command in the Commands dock of ONE window that shows the session. */
  runInDock: (
    sessionId: string,
    cmd: { id: string; name: string; command: string; openPreview: boolean },
  ) => Promise<RuleDockRun>;
  /** Start a session shell no window owns (terminal.ts › startUnownedTerminal). */
  startUnowned: (opts: {
    id: string;
    cwd: string;
    initialCommand: string;
  }) => Promise<'started' | 'running' | 'starting' | 'refused'>;
  /** Whether a host answers now (a shell there would park until it does). */
  hostOnline: (hostId: string) => boolean;
  /** The sessions terminal `ptyId` belongs to (its id's session, else the layouts that hold it). */
  sessionsOfPty: (ptyId: string) => Promise<string[]>;
  hasTerminal: (id: string) => boolean;
  foregroundBusy: (id: string) => Promise<boolean>;
  typeInto: (id: string, data: string) => void;
  /** Tell the user (their notification settings apply); null when no window answered. */
  notify: (
    sessionId: string,
    text: string,
  ) => Promise<'shown' | 'sound' | 'watched' | 'off' | 'cooldown' | null>;
  /** A failed job's log, cleaned and masked (pipelines/index.ts › readJobLog). */
  readJobLog: (
    folder: string,
    jobId: string,
  ) => Promise<{ log: string; truncated: boolean } | { error: string }>;
  /** Hand the logs to the session's agent through the ship flow's path, in ONE window. */
  sendCiLog: (
    sessionId: string,
    send: CiLogSend,
  ) => Promise<{ ok: true } | { error: string; code?: 1 | 2 | 3 }>;
  /**
   * What a folder has checked out, on the session's machine: its branch, its
   * HEAD commit and its upstream's, when it has one.
   */
  headOf: (
    folder: string,
    hostId: string | null,
  ) => Promise<{ branch: string; head: string; upstream: string | null } | null>;
};

const sessionLike = (row: unknown): { id: string; projectId: string; status: string } | null => {
  const r = row as { id?: unknown; projectId?: unknown; status?: unknown } | null;
  return r &&
    typeof r.id === 'string' &&
    typeof r.projectId === 'string' &&
    typeof r.status === 'string'
    ? { id: r.id, projectId: r.projectId, status: r.status }
    : null;
};

/** A branch name as a line shows it: a stranger may name a branch, so anything hidden or long reads "its branch". */
export function shownRef(ref: string): string {
  return !ref || ref.length > 64 || hasHidden(ref) ? 'its branch' : ref;
}

const causeText = (f: Firing, pipelineWord: string): string => {
  switch (f.cause.kind) {
    case 'finished':
      return 'after the session finished a turn';
    case 'waiting':
      return `after the session waited for you ${f.cause.minutes} minutes`;
    case 'pipeline':
      return `after ${pipelineWord} #${f.cause.pipeline.number} failed on ${shownRef(f.cause.pipeline.ref)}`;
  }
};

const HOUR_MS = 60 * 60_000;

export function createAutomations(deps: AutomationDeps) {
  const engine = createAutomationEngine();
  const sessionQueue = createKeyedQueue();
  const folderQueue = createKeyedQueue();
  /** Held firings already logged, per rule and session, this hour (no entry per refusal). */
  const heldNoted = new Map<string, number>();
  /** Resolves once the baseline is read: rows that come before wait for it. */
  let markStarted: () => void = () => {};
  const startedP = new Promise<void>((r) => {
    markStarted = r;
  });
  let started = false;
  /** Terminals that ended lately, and when (`TERMINAL_END_GRACE_MS`). */
  const ended = new Map<string, number>();

  /** Whether one of the session's terminals ended just now. */
  const terminalJustEnded = async (sessionId: string, now: number): Promise<boolean> => {
    for (const [ptyId, at] of ended) {
      if (now - at > TERMINAL_END_GRACE_MS) {
        ended.delete(ptyId);
        continue;
      }
      const of = await deps.sessionsOfPty(ptyId).catch((): string[] => []);
      if (of.includes(sessionId)) return true;
    }
    return false;
  };

  const base = (f: Firing) => ({
    sessionId: f.sessionId,
    projectId: f.projectId,
    ptyId: '',
    ruleId: f.rule.id,
    ns: 'automations',
  });

  const logHeld = (f: Firing, why: Exclude<Admission, 'ok'>, now: number): void => {
    const k = `${f.rule.id}\0${f.sessionId}\0${why}`;
    if (now - (heldNoted.get(k) ?? -Infinity) < HOUR_MS) return;
    heldNoted.set(k, now);
    deps.log({
      ...base(f),
      verb: 'held',
      text:
        why === 'rate'
          ? `held back: it ran 3 times for this session in the last hour`
          : `held back: the failure came from the turn it started itself`,
    });
  };

  /** Run one admitted firing and log what became of it. */
  const run = async (f: Firing, pipelineWord: string): Promise<void> => {
    const db = await deps.db();
    const place = await sessionPlace(db, f.sessionId);
    if (!place || place.status === 'archived') return;
    const entry = { ...base(f), verb: f.rule.action };
    const after = causeText(f, pipelineWord);
    switch (f.rule.action) {
      case 'run-command': {
        const cmd = await runnableCommandById(db, {
          projectId: f.rule.projectId,
          id: f.rule.commandId ?? '',
        });
        if (isActionError(cmd)) {
          deps.log({ ...entry, text: `did not run a command ${after}: ${cmd.error}` });
          return;
        }
        const ran = await runCommand(place, cmd);
        deps.log({ ...entry, text: `${ran.replace('%', `"${cmd.name}"`)} ${after}` });
        return;
      }
      case 'notify': {
        const text =
          f.cause.kind === 'finished'
            ? 'Finished a turn'
            : f.cause.kind === 'waiting'
              ? `Has waited for you ${f.cause.minutes} minutes`
              : `${pipelineWord} #${f.cause.pipeline.number} failed on ${shownRef(f.cause.pipeline.ref)}`;
        const outcome = await deps.notify(f.sessionId, text);
        deps.log({
          ...entry,
          text:
            outcome === 'shown'
              ? `notified you ${after}`
              : outcome === 'sound'
                ? `played its sound ${after} (desktop alerts are off)`
                : outcome === 'watched'
                  ? `did not notify you ${after}: you were looking at the session`
                  : outcome === 'off'
                    ? `did not notify you ${after}: notifications are off`
                    : outcome === 'cooldown'
                      ? `did not notify you ${after}: another alert went out a moment ago`
                      : `did not notify you ${after}: no double0 window answered`,
        });
        return;
      }
      case 'send-ci-log': {
        if (f.cause.kind !== 'pipeline') return;
        // Never into an agent that works or waits on the user: the log would
        // land in the middle of its turn.
        if (place.status === 'active' || place.status === 'needs-input') {
          deps.log({ ...entry, text: `did not send the CI log ${after}: the agent was busy` });
          return;
        }
        const p = f.cause.pipeline as PipelineWithJobs;
        const failed = (p.stages ?? [])
          .flatMap((s) => s.jobs ?? [])
          .filter((j) => j.status === 'failed')
          .slice(0, CI_LOG_JOBS);
        const jobs: CiLogSend['jobs'] = [];
        for (const j of failed) {
          const r = await deps.readJobLog(place.folder, j.id);
          if ('log' in r) jobs.push({ job: j.name, log: r.log, truncated: r.truncated });
        }
        if (jobs.length === 0) {
          deps.log({
            ...entry,
            text: `did not send the CI log ${after}: no failed job's log could be read`,
          });
          return;
        }
        const sentAt = deps.now();
        const sent = await deps.sendCiLog(f.sessionId, {
          pipeline: `${pipelineWord} #${p.number}`,
          ref: p.ref,
          sha: p.sha,
          jobs,
        });
        // The turn this send started is the rule's: what it causes never fires the rule again.
        if ('ok' in sent) engine.noteKick(f.rule.id, f.sessionId, sentAt);
        deps.log({
          ...entry,
          text:
            'ok' in sent
              ? `sent the failed jobs' logs to the agent ${after}`
              : `did not send the CI log ${after}: ${sent.error}`,
        });
        return;
      }
    }
  };

  /**
   * A saved command in the session's dock: a window that shows the session
   * runs it there (shown, never focused); with none, main starts the dock's
   * shell itself under the dock's id, which the dock adopts when it mounts.
   * Returns a phrase with `%` for the command's name.
   */
  const runCommand = async (
    place: SessionPlace,
    cmd: { id: string; name: string; command: string; openPreview: boolean },
  ): Promise<string> => {
    const docked = await deps.runInDock(place.id, cmd);
    if (docked === 'unknown') return 'may have run % (no double0 window said)';
    if (docked && 'ptyId' in docked) return docked.already ? 'found % running already' : 'ran %';
    if (docked && 'error' in docked && docked.code !== 3) return `did not run % (${docked.error})`;
    const ptyId = `commands:${place.id}:${cmd.id}`;
    if (deps.hasTerminal(ptyId)) {
      if (await deps.foregroundBusy(ptyId).catch(() => true)) return 'found % running already';
      // Its shell sits at its prompt: type the command into it, as the dock does.
      deps.typeInto(ptyId, `${cmd.command}\r`);
      return 'ran %';
    }
    // A host away: never a shell that parks until it answers (nor one that
    // wakes a host the user disconnected).
    if (place.hostId && !deps.hostOnline(place.hostId)) return 'did not run % (its host is away)';
    const started = await deps.startUnowned({
      id: ptyId,
      cwd: place.folder,
      initialCommand: cmd.command,
    });
    return started === 'started'
      ? 'ran %'
      : started === 'refused'
        ? 'did not run % (its shell did not start)'
        : 'found % starting already';
  };

  /** Admit and run firings, one after another. */
  const fire = async (firings: Firing[], pipelineWord = 'CI run'): Promise<void> => {
    for (const f of firings) {
      const now = deps.now();
      const verdict = engine.admit(f, now);
      if (verdict !== 'ok') {
        logHeld(f, verdict, now);
        continue;
      }
      try {
        await run(f, pipelineWord);
      } catch (err) {
        console.warn('[automations] a rule failed:', err);
      }
    }
  };

  const rulesCache = async (projectIds: string[]): Promise<Map<string, RuleRow[]>> => {
    const db = await deps.db();
    const out = new Map<string, RuleRow[]>();
    for (const id of projectIds) out.set(id, await rulesOfProject(db, id));
    return out;
  };

  return {
    /** The baseline: every session's status now, the hour's firings from the log. */
    async start(): Promise<void> {
      const now = deps.now();
      engine.seed(await liveSessionStatuses(await deps.db()), now);
      engine.seedFired(
        deps
          .entries()
          .filter((e) => e.ruleId && e.verb !== 'held' && now - Date.parse(e.at) < HOUR_MS)
          .map((e) => ({
            ruleId: e.ruleId as string,
            sessionId: e.sessionId,
            at: Date.parse(e.at),
          })),
      );
      started = true;
      markStarted();
    },

    /**
     * A session row was written (main's row feed). One main put back itself
     * (`meta.reset`: the stale-session sweep, a launch reconcile) is the new
     * baseline, never an event; so is a turn that ended as one of the
     * session's terminals did (a tab closed, Stop all). Rows written before
     * the baseline was read wait for it.
     */
    onSessionRow(raw: unknown, meta: { reset?: boolean } = {}): Promise<void> {
      const row = sessionLike(raw);
      if (!row) return Promise.resolve();
      return sessionQueue.run(row.id, async () => {
        await startedP;
        const now = deps.now();
        if (meta.reset) {
          engine.rebase(row, now);
          return;
        }
        // Rules are read only when the status moved: rows are written often.
        const prev = engine.statusOf(row.id);
        const changed = prev !== row.status;
        if (
          changed &&
          prev === 'active' &&
          (row.status === 'idle' || row.status === 'finished') &&
          (await terminalJustEnded(row.id, now))
        ) {
          engine.rebase(row, now);
          return;
        }
        const rules = changed ? await rulesOfProject(await deps.db(), row.projectId) : [];
        await fire(engine.onSession(row, rules, now));
      });
    },

    /** A terminal ended (an exit, a tab closed, Stop all). */
    onTerminalGone(ptyId: string): void {
      ended.set(ptyId, deps.now());
    },

    onSessionGone(sessionId: string): void {
      engine.onSessionGone(sessionId);
    },

    /** The waiting rules' clock. */
    async tick(): Promise<void> {
      if (!started) return;
      const projects = engine.waitingProjects();
      if (projects.length === 0) return;
      const rules = await rulesCache(projects);
      await fire(engine.tick((id) => rules.get(id) ?? [], deps.now()));
    },

    /**
     * A CI snapshot main fetched for a folder (pipelines/index.ts). Fires only
     * for the one session that sits in that folder with that branch checked
     * out - the ship flow's rule: anywhere else the agent would change code
     * the pipeline never saw; several sessions in one folder fire nothing.
     */
    onPipelines(
      folder: string,
      provider: string | null,
      pipelines: readonly PipelineWithJobs[],
    ): Promise<void> {
      return folderQueue.run(folder, async () => {
        await startedP;
        const failures = engine.newFailures(folder, pipelines, deps.now());
        if (failures.length === 0) return;
        const db = await deps.db();
        const sessions = await sessionsAtFolder(db, folder);
        if (sessions.length !== 1) return;
        const session = sessions[0];
        const rules = await rulesOfProject(db, session.projectId);
        if (!rules.some((r) => r.enabled && r.trigger === 'pipeline-failed')) return;
        const head = await deps.headOf(folder, session.hostId);
        if (!head) return;
        const word = provider === 'gitlab' ? 'pipeline' : 'CI run';
        for (const p of failures) {
          // Only the project's own code at what this folder has: a fork's
          // pull request can carry the same branch name, and its log is a
          // stranger's text; a run of another commit is not what the agent
          // would change.
          if (p.fromFork || p.ref !== head.branch) continue;
          if (p.sha !== head.head && p.sha !== head.upstream) continue;
          await fire(engine.pipelineFirings(session, p, rules), word);
        }
      });
    },

    /** Tests: the engine underneath. */
    engine,
  };
}

export type Automations = ReturnType<typeof createAutomations>;
