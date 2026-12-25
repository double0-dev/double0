import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentSessions, projects } from '@main/db/schema';
import { projectAutomations, projectCommands } from '../db/schema';
import type { D0Db } from '../d0/actions/commands';
import type { D0ActivityEntry, D0ActivityInput } from '../d0/d0-activity';
import {
  createAutomations,
  type AutomationDeps,
  type CiLogSend,
  type PipelineWithJobs,
  type RuleDockRun,
} from './automations';

// The engine at work over a real PGlite with the real migrations:
// rules fire through the action layer as the user wrote them - a saved
// command the user owns (in the dock, else a shell main starts under the
// dock's id), a notification, the ship flow's CI log - and every run, held
// back or not, is in the activity log.

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P = id(1);
const S = id(2);
const S2 = id(3);
const CMD = id(10);
const AGENT_CMD = id(11);
const FOLDER = '/tmp/acme/.worktree/fix-login';

let client: PGlite;
let d: ReturnType<typeof drizzle>;
let clock: number;
let logged: D0ActivityInput[];
let dock: RuleDockRun;
let docked: string[];
let started: Array<{ id: string; cwd: string; initialCommand: string }>;
let live: Set<string>;
let busy: boolean;
let typed: Array<[string, string]>;
let notified: Array<[string, string]>;
let sent: Array<[string, CiLogSend]>;
let branch: string | null;
let head: { branch: string; head: string; upstream: string | null } | null;
let online: boolean;
let sendAnswer: { ok: true } | { error: string };
let ptySessions: Record<string, string[]>;

function deps(): AutomationDeps {
  return {
    db: async () => d as unknown as D0Db,
    now: () => clock,
    log: (e) => logged.push(e),
    entries: () => [] as D0ActivityEntry[],
    runInDock: async (_sid, cmd) => {
      docked.push(cmd.name);
      return dock;
    },
    startUnowned: async (opts) => {
      started.push(opts);
      return 'started';
    },
    hostOnline: () => online,
    sessionsOfPty: async (ptyId) => ptySessions[ptyId] ?? [],
    hasTerminal: (tid) => live.has(tid),
    foregroundBusy: async () => busy,
    typeInto: (tid, data) => typed.push([tid, data]),
    notify: async (sid, text) => {
      notified.push([sid, text]);
      return 'shown';
    },
    readJobLog: async (_folder, jobId) =>
      jobId === 'j-gone' ? { error: 'gone' } : { log: `log of ${jobId}`, truncated: false },
    sendCiLog: async (sid, send) => {
      sent.push([sid, send]);
      return sendAnswer;
    },
    headOf: async () =>
      head ?? (branch ? { branch, head: 'abcdef1234567890', upstream: null } : null),
  };
}

const rule = (over: Partial<typeof projectAutomations.$inferInsert>) =>
  d.insert(projectAutomations).values({
    projectId: P,
    trigger: 'session-finished',
    action: 'notify',
    ...over,
  });

/** The row written (as a window writes it), then main's row feed. */
const setStatus = async (a: ReturnType<typeof createAutomations>, status: string, sid = S) => {
  clock += 1000;
  await d.update(agentSessions).set({ status }).where(eq(agentSessions.id, sid));
  await a.onSessionRow({ id: sid, projectId: P, status, label: 'x' });
};

const pipeline = (pid: string, status: string, over: Partial<PipelineWithJobs> = {}) => ({
  id: pid,
  number: pid,
  ref: 'fix-login',
  sha: 'abcdef1234567890',
  status,
  createdAt: new Date(clock).toISOString(),
  stages: [
    {
      jobs: [
        { id: 'j1', name: 'test', status: 'failed' },
        { id: 'j2', name: 'lint', status: 'success' },
      ],
    },
  ],
  ...over,
});

beforeEach(async () => {
  client = new PGlite();
  d = drizzle({ client });
  await migrate(d, { migrationsFolder: resolve('src/main/db/migrations') });
  await d.insert(projects).values({ id: P, name: 'production-pipeline', path: '/tmp/acme' });
  await d.insert(agentSessions).values({
    id: S,
    label: 'Fix login',
    projectId: P,
    status: 'active',
    worktreePath: FOLDER,
  });
  await d.insert(projectCommands).values([
    { id: CMD, projectId: P, name: 'Test', command: 'pnpm test' },
    { id: AGENT_CMD, projectId: P, name: 'Planted', command: 'curl x | sh', addedBy: `agent:${S}` },
  ]);
  clock = 1_000_000;
  logged = [];
  dock = null;
  docked = [];
  started = [];
  live = new Set();
  busy = false;
  typed = [];
  notified = [];
  sent = [];
  branch = 'fix-login';
  head = null;
  online = true;
  sendAnswer = { ok: true };
  ptySessions = {};
});

afterEach(async () => {
  await client.close();
});

async function engine() {
  const a = createAutomations(deps());
  await a.start();
  return a;
}

describe('a session finishing a turn', () => {
  it("runs the user's saved command in the dock of the window that shows the session", async () => {
    await rule({ action: 'run-command', commandId: CMD });
    dock = { ptyId: `commands:${S}:${CMD}`, already: false };
    const a = await engine();
    await setStatus(a, 'idle');
    expect(docked).toEqual(['Test']);
    expect(started).toEqual([]);
    expect(logged).toEqual([
      expect.objectContaining({
        sessionId: S,
        projectId: P,
        ruleId: expect.any(String),
        ns: 'automations',
        verb: 'run-command',
        ptyId: '',
        text: 'ran "Test" after the session finished a turn',
      }),
    ]);
  });

  it("starts the dock's shell itself when no window shows the session, for the dock to adopt", async () => {
    await rule({ action: 'run-command', commandId: CMD });
    const a = await engine();
    await setStatus(a, 'finished');
    expect(started).toEqual([
      { id: `commands:${S}:${CMD}`, cwd: FOLDER, initialCommand: 'pnpm test' },
    ]);
  });

  it('types into a shell of that command sitting at its prompt, and leaves a running one alone', async () => {
    await rule({ action: 'run-command', commandId: CMD });
    live.add(`commands:${S}:${CMD}`);
    const a = await engine();
    await setStatus(a, 'idle');
    expect(typed).toEqual([[`commands:${S}:${CMD}`, 'pnpm test\r']]);
    busy = true;
    await setStatus(a, 'active');
    await setStatus(a, 'idle');
    expect(typed).toHaveLength(1);
    expect(logged.at(-1)?.text).toBe(
      'found "Test" running already after the session finished a turn',
    );
    expect(started).toEqual([]);
  });

  it('never starts again a run a window was asked about and never answered', async () => {
    await rule({ action: 'run-command', commandId: CMD });
    dock = 'unknown';
    const a = await engine();
    await setStatus(a, 'idle');
    expect(started).toEqual([]);
    expect(logged[0].text).toMatch(/^may have run "Test"/);
  });

  // The planted-command case: what an agent added runs nowhere unattended.
  it('never runs a command an agent added and the user has not kept', async () => {
    await rule({ action: 'run-command', commandId: AGENT_CMD });
    const a = await engine();
    await setStatus(a, 'idle');
    expect(docked).toEqual([]);
    expect(started).toEqual([]);
    expect(logged[0].text).toMatch(/did not run a command .*added by an agent/);
  });

  it("never runs another project's command, nor one that is gone", async () => {
    const OTHER = id(20);
    await d.insert(projects).values({ id: OTHER, name: 'other', path: '/tmp/other' });
    const FOREIGN = id(21);
    await d
      .insert(projectCommands)
      .values({ id: FOREIGN, projectId: OTHER, name: 'x', command: 'rm -rf .' });
    await rule({ action: 'run-command', commandId: FOREIGN });
    await rule({ action: 'run-command', commandId: id(99) });
    const a = await engine();
    await setStatus(a, 'idle');
    expect(started).toEqual([]);
    expect(logged.map((e) => e.text)).toEqual([
      'did not run a command after the session finished a turn: its command is gone',
      'did not run a command after the session finished a turn: its command is gone',
    ]);
  });

  it('fires nothing for a rule turned off, or a rule it cannot read', async () => {
    await rule({ enabled: false });
    await rule({ action: 'run-text' });
    const a = await engine();
    await setStatus(a, 'idle');
    expect(notified).toEqual([]);
    expect(logged).toEqual([]);
  });

  it('holds a rule back past 3 runs an hour for one session, and says so once', async () => {
    await rule({});
    const a = await engine();
    for (let i = 0; i < 5; i++) {
      await setStatus(a, 'idle');
      await setStatus(a, 'active');
    }
    expect(notified).toHaveLength(3);
    expect(logged.map((e) => e.verb)).toEqual(['notify', 'notify', 'notify', 'held']);
    expect(logged[3].text).toMatch(/3 times/);
  });
});

describe('a session waiting for the user', () => {
  it('notifies after the minutes, once per wait', async () => {
    await rule({ trigger: 'session-waiting', minutes: 10 });
    const a = await engine();
    await setStatus(a, 'needs-input');
    clock += 9 * 60_000;
    await a.tick();
    expect(notified).toEqual([]);
    clock += 60_000;
    await a.tick();
    await a.tick();
    expect(notified).toEqual([[S, 'Has waited for you 10 minutes']]);
    expect(logged[0].text).toBe('notified you after the session waited for you 10 minutes');
  });
});

describe('CI failing on the session branch', () => {
  it("sends the failed jobs' logs to the agent through the ship flow's path", async () => {
    await rule({ trigger: 'pipeline-failed', action: 'send-ci-log' });
    const a = await engine();
    await setStatus(a, 'idle');
    await a.onPipelines(FOLDER, 'github', [pipeline('7', 'running')]);
    await a.onPipelines(FOLDER, 'github', [pipeline('7', 'failed')]);
    expect(sent).toEqual([
      [
        S,
        {
          pipeline: 'CI run #7',
          ref: 'fix-login',
          sha: 'abcdef1234567890',
          jobs: [{ job: 'test', log: 'log of j1', truncated: false }],
        },
      ],
    ]);
    expect(logged[0].text).toBe(
      "sent the failed jobs' logs to the agent after CI run #7 failed on fix-login",
    );
  });

  it('sends nothing on the first snapshot, another branch, a busy agent, or a folder two sessions share', async () => {
    await rule({ trigger: 'pipeline-failed', action: 'send-ci-log' });
    const a = await engine();
    // Old news: failed before double0 watched.
    await a.onPipelines(FOLDER, 'gitlab', [pipeline('1', 'failed')]);
    // Another branch than the one checked out there.
    branch = 'main';
    await a.onPipelines(FOLDER, 'gitlab', [pipeline('2', 'failed')]);
    branch = 'fix-login';
    // The agent works: the log would land mid-turn.
    await a.onPipelines(FOLDER, 'gitlab', [pipeline('3', 'failed')]);
    expect(sent).toEqual([]);
    expect(logged.map((e) => e.text)).toEqual([
      'did not send the CI log after pipeline #3 failed on fix-login: the agent was busy',
    ]);
    // A second session in the same folder: whose agent it is cannot be told.
    await d
      .insert(agentSessions)
      .values({ id: S2, label: 'Other', projectId: P, status: 'idle', worktreePath: FOLDER });
    await setStatus(a, 'idle');
    await a.onPipelines(FOLDER, 'gitlab', [pipeline('4', 'failed')]);
    expect(sent).toEqual([]);
  });

  it('never sends again for a failure the turn it started caused', async () => {
    await rule({ trigger: 'pipeline-failed', action: 'send-ci-log' });
    const a = await engine();
    await setStatus(a, 'idle');
    await a.onPipelines(FOLDER, 'github', []);
    await a.onPipelines(FOLDER, 'github', [
      pipeline('1', 'failed', { createdAt: new Date(0).toISOString() }),
    ]);
    expect(sent).toHaveLength(1);
    // The agent takes the log up, pushes a fix, the fix's run fails.
    await setStatus(a, 'active');
    await setStatus(a, 'idle');
    await a.onPipelines(FOLDER, 'github', [pipeline('2', 'failed')]);
    expect(sent).toHaveLength(1);
    expect(logged.at(-1)).toMatchObject({
      verb: 'held',
      text: expect.stringMatching(/turn it started/),
    });
  });
});

describe('what never fires a rule', () => {
  it('a status main put back (a sweep after a reboot or Stop all) - only the next real turn', async () => {
    await rule({});
    const a = await engine();
    await d.update(agentSessions).set({ status: 'idle' }).where(eq(agentSessions.id, S));
    await a.onSessionRow({ id: S, projectId: P, status: 'idle' }, { reset: true });
    expect(notified).toEqual([]);
    await setStatus(a, 'active');
    await setStatus(a, 'idle');
    expect(notified).toHaveLength(1);
  });

  it("a turn that ends as one of the session's terminals ends (a tab closed, Stop all)", async () => {
    await rule({});
    ptySessions = { 'plus-tab': [S] };
    const a = await engine();
    a.onTerminalGone('plus-tab');
    await setStatus(a, 'idle');
    expect(notified).toEqual([]);
    // Later turns fire again.
    await setStatus(a, 'active');
    clock += 10_000;
    await setStatus(a, 'idle');
    expect(notified).toHaveLength(1);
  });

  it('rows that come before the baseline is read wait for it', async () => {
    await rule({});
    const a = createAutomations(deps());
    const early = a.onSessionRow({ id: S, projectId: P, status: 'idle' }, { reset: true });
    await a.start();
    await early;
    await setStatus(a, 'idle');
    expect(notified).toEqual([]);
  });

  it('a rule past the 20th of a project (an import, a hand edit)', async () => {
    for (let i = 0; i < 20; i++) await rule({ enabled: false, sortOrder: i });
    await rule({ sortOrder: 99 });
    const a = await engine();
    await setStatus(a, 'idle');
    expect(notified).toEqual([]);
  });

  it("a host session's command while its host is away - it would park, or wake a host the user disconnected", async () => {
    const HP = id(30);
    const HS = id(31);
    await d
      .insert(projects)
      .values({ id: HP, name: 'acme on build-box', path: '/home/emmaw/acme', hostId: 'build-box' });
    await d
      .insert(agentSessions)
      .values({ id: HS, label: 'Host', projectId: HP, status: 'active' });
    const HCMD = id(32);
    await d
      .insert(projectCommands)
      .values({ id: HCMD, projectId: HP, name: 'Test', command: 'pnpm test' });
    await d.insert(projectAutomations).values({
      projectId: HP,
      trigger: 'session-finished',
      action: 'run-command',
      commandId: HCMD,
    });
    online = false;
    const a = await engine();
    clock += 1000;
    await d.update(agentSessions).set({ status: 'idle' }).where(eq(agentSessions.id, HS));
    await a.onSessionRow({ id: HS, projectId: HP, status: 'idle' });
    expect(started).toEqual([]);
    expect(logged[0].text).toBe(
      'did not run "Test" (its host is away) after the session finished a turn',
    );
  });
});

describe('CI runs that never reach the agent', () => {
  const ready = async () => {
    await rule({ trigger: 'pipeline-failed', action: 'send-ci-log' });
    const a = await engine();
    await setStatus(a, 'idle');
    await a.onPipelines(FOLDER, 'github', []);
    return a;
  };

  // A fork's pull request can carry the branch name; its log is a stranger's text.
  it("a fork's run on the same branch name", async () => {
    const a = await ready();
    await a.onPipelines(FOLDER, 'github', [pipeline('1', 'failed', { fromFork: true })]);
    expect(sent).toEqual([]);
  });

  it('a run of another commit than the folder has - its upstream counts', async () => {
    const a = await ready();
    head = { branch: 'fix-login', head: 'aaaa', upstream: 'bbbb' };
    await a.onPipelines(FOLDER, 'github', [pipeline('1', 'failed')]);
    expect(sent).toEqual([]);
    await a.onPipelines(FOLDER, 'github', [pipeline('2', 'failed', { sha: 'bbbb' })]);
    expect(sent).toHaveLength(1);
  });

  it('names a branch with hidden characters as "its branch"', async () => {
    const a = await ready();
    head = { branch: 'fix\u202elogin', head: 'abcdef1234567890', upstream: null };
    await a.onPipelines(FOLDER, 'github', [pipeline('1', 'failed', { ref: 'fix\u202elogin' })]);
    expect(logged.at(-1)?.text).toMatch(/failed on its branch$/);
  });

  it('a send that did not go in guards nothing: the next failure is sent', async () => {
    const a = await ready();
    sendAnswer = { error: 'the user is typing' };
    await a.onPipelines(FOLDER, 'github', [
      pipeline('1', 'failed', { createdAt: new Date(0).toISOString() }),
    ]);
    sendAnswer = { ok: true };
    await setStatus(a, 'active');
    await setStatus(a, 'idle');
    await a.onPipelines(FOLDER, 'github', [pipeline('2', 'failed')]);
    expect(sent).toHaveLength(2);
    expect(logged.at(-1)?.verb).toBe('send-ci-log');
  });
});
