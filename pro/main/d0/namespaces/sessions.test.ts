import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentSessions, projects } from '@main/db/schema';
import { projectAgentTools, sessionSpawns } from '../../db/schema';
import type { D0Db } from '../actions/commands';
import { pruneSpawns, waitWord } from '../actions/sessions';
import { createActivityLog, type ActivityLog } from '../d0-activity';
import { createLimiter } from '../d0-limits';
import { D0Server } from '../d0-server';
import { tokenFor } from '../../browser/agent-token';
import {
  KICK_GRACE_MS,
  LAUNCH_MS,
  QUESTION_MS,
  noteKickedStatus,
  SESSION_REFUSAL_MS,
  WAIT_ROUND_MS,
  sessionHandler,
  type LaunchResult,
  type NewAnswer,
  type NoAnswer,
  type SessionAsk,
  type SessionsTools,
} from './sessions';
import type { WindowResult } from './workspace';

// `d0 session` through the dispatcher, against a
// real PGlite: the Start sessions switch off refuses before any ask; a
// refused question leaves nothing behind; a session `d0` started may not
// start or prompt sessions (no nesting); the hourly and live-children caps;
// a relayed request asks every time and stays on its host's projects; a
// send never reaches another project, the caller itself or a busy session;
// agent text with anything hidden is refused before the user sees it;
// wait's status mapping.

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P = id(1);
const S = id(2);
const IDLE = id(3);
const BUSY = id(4);
const OTHER_P = id(5);
const OTHER_S = id(6);
const HP = id(7);
const HS = id(8);
const HS2 = id(9);
const SECRET = Buffer.alloc(32, 7);
const TEMPLATE = { command: 'claude', agentLabel: 'Claude Code' };

let client: PGlite;
let d: ReturnType<typeof drizzle>;
let dir: string;
let log: ActivityLog;
let asks: Array<{ op: string; payload: unknown }>;
let newAnswer: NewAnswer | NoAnswer;
let sendAnswer: SessionAsk | NoAnswer;
let launchAnswer: LaunchResult;
let sendResult: WindowResult;
let clock: number;
let nextId: number;
/** The time left before the deadline, held by a test (null = the server's). */
let leftMs: number | null;
/** Holds every question open until it resolves (concurrent requests). */
let hold: Promise<void> | null;
let timeouts: Array<{ op: string; ms: number }>;
/** A launch that reports a failure but whose row landed all the same. */
let launchInsertsAnyway = false;
let tools: SessionsTools<{ id: number }>;
let server: D0Server<{ id: number }>;
/** What the launch saw in session_spawns when it ran. */
let spawnRowAtLaunch: boolean | null;
/** The deadline passes while the user answers. */
let expireOnAnswer: boolean;

beforeEach(async () => {
  client = new PGlite();
  d = drizzle({ client });
  await migrate(d, { migrationsFolder: resolve('src/main/db/migrations') });
  await d.insert(projects).values([
    { id: P, name: 'production-pipeline', path: '/tmp/acme' },
    { id: OTHER_P, name: 'other', path: '/tmp/other' },
    {
      id: HP,
      name: 'acme on build-box',
      path: '/home/emmaw/acme',
      hostId: 'build-box',
      linkedProjectId: P,
    },
  ]);
  await d.insert(agentSessions).values([
    { id: S, label: 'Lead', projectId: P, sortOrder: 0, status: 'idle' },
    { id: IDLE, label: 'Fix login', projectId: P, sortOrder: 1, status: 'idle' },
    { id: BUSY, label: 'Refactor', projectId: P, sortOrder: 2, status: 'active' },
    { id: OTHER_S, label: 'Not yours', projectId: OTHER_P, status: 'idle' },
    { id: HS, label: 'Host lead', projectId: HP, status: 'idle' },
    { id: HS2, label: 'Host helper', projectId: HP, status: 'idle' },
  ]);
  await d.insert(projectAgentTools).values([
    { id: P, sessions: true },
    { id: HP, sessions: true },
  ]);
  dir = mkdtempSync(join(tmpdir(), 'd0-sessions-'));
  log = createActivityLog({ file: join(dir, 'agent-activity.jsonl') });
  asks = [];
  newAnswer = { answer: 'yes', template: TEMPLATE };
  sendAnswer = 'yes';
  launchAnswer = { ok: true, branch: 'fix-login' };
  sendResult = { ok: true };
  clock = 1_000_000;
  nextId = 100;
  leftMs = null;
  hold = null;
  timeouts = [];
  spawnRowAtLaunch = null;
  expireOnAnswer = false;
  launchInsertsAnyway = false;
  tools = {
    db: d as unknown as D0Db,
    log: (e) => log.append(e),
    confirmNew: async (_c, q, ms) => {
      asks.push({ op: 'confirm-new', payload: q });
      timeouts.push({ op: 'confirm-new', ms });
      if (hold) await hold;
      return newAnswer;
    },
    launch: async (caller, plan, ms) => {
      asks.push({ op: 'launch', payload: plan });
      timeouts.push({ op: 'launch', ms });
      const [row] = await d
        .select()
        .from(sessionSpawns)
        .where(eq(sessionSpawns.id, plan.sessionId));
      spawnRowAtLaunch = !!row;
      if ('ok' in launchAnswer || launchInsertsAnyway)
        await d.insert(agentSessions).values({
          id: plan.sessionId,
          label: plan.branch,
          projectId: caller.projectId,
          status: 'active',
        });
      return launchAnswer;
    },
    confirmSend: async (_c, q, ms) => {
      asks.push({ op: 'confirm-send', payload: q });
      timeouts.push({ op: 'confirm-send', ms });
      if (hold) await hold;
      return sendAnswer;
    },
    send: async (_c, target) => {
      asks.push({ op: 'send', payload: target });
      return sendResult;
    },
    asking: new Set(),
    refused: new Map(),
    kicks: new Map(),
    newSessionId: () => id(nextId++),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  };
  let expired = false;
  server = new D0Server<{ id: number }>({
    secret: SECRET,
    browser: null,
    limiter: createLimiter({ now: () => clock }),
    caller: {
      windowsOf: () => [{ id: 1 }],
      askSession: async () => null,
      layoutSessionsOf: async () => [],
      sessionRow: async (sid) => {
        const [row] = await d.select().from(agentSessions).where(eq(agentSessions.id, sid));
        return row ?? null;
      },
      projectRow: async (pid) => {
        const [row] = await d.select().from(projects).where(eq(projects.id, pid));
        return row ?? null;
      },
    },
    agentTools: async (pid) => {
      const [row] = await d.select().from(projectAgentTools).where(eq(projectAgentTools.id, pid));
      return row ?? null;
    },
    handlers: {
      // The deadline, held by the test: passes while the user answers.
      session: (caller, req, ctx) => {
        expired = false;
        const answer = tools.confirmNew;
        const answerSend = tools.confirmSend;
        const t: SessionsTools<{ id: number }> = {
          ...tools,
          confirmNew: async (c, q, ms) => {
            const a = await answer(c, q, ms);
            if (expireOnAnswer) expired = true;
            return a;
          },
          confirmSend: async (c, q, ms) => {
            const a = await answerSend(c, q, ms);
            if (expireOnAnswer) expired = true;
            return a;
          },
        };
        return sessionHandler(() => t)(caller, req, {
          expired: () => expired || ctx.expired(),
          left: () => leftMs ?? ctx.left?.() ?? 125_000,
        });
      },
    },
  });
});

afterEach(async () => {
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});

const d0 = (
  cmd: string,
  args: string[] = [],
  more: { rest?: string[]; flags?: Record<string, string | boolean>; sid?: string } = {},
) =>
  server.handleLine(
    JSON.stringify({
      v: 1,
      ns: 'session',
      token: tokenFor(SECRET, `conversation:${more.sid ?? S}`),
      cmd,
      args,
      flags: more.flags ?? {},
      ...(more.rest ? { rest: more.rest } : {}),
    }),
  );

const NEW = { flags: { branch: 'Fix login', prompt: 'Make the login test pass' } };

const spawns = () => d.select().from(sessionSpawns);

describe('the Start sessions switch', () => {
  it('is off by default and refuses every verb before anything is asked', async () => {
    await d.delete(projectAgentTools).where(eq(projectAgentTools.id, P));
    for (const [cmd, args, more] of [
      ['new', [], NEW],
      ['send', [IDLE, 'hello'], {}],
      ['wait', [IDLE], {}],
    ] as const) {
      const r = await d0(cmd, [...args], more);
      expect(r, cmd).toMatchObject({ code: 2 });
      expect(r.err).toContain('Start sessions');
    }
    expect(asks).toEqual([]);
  });
});

describe('d0 session new', () => {
  it('asks with the branch and the prompt as written, records the child before launching it', async () => {
    const r = await d0('new', [], NEW);
    expect(r).toMatchObject({ code: 0 });
    expect(r.out).toContain(`started session ${id(100).slice(0, 8)} on branch fix-login`);
    expect(asks.map((a) => a.op)).toEqual(['confirm-new', 'launch']);
    expect(asks[0].payload).toEqual({ branch: 'Fix login', prompt: 'Make the login test pass' });
    expect(asks[1].payload).toEqual({
      sessionId: id(100),
      branch: 'Fix login',
      prompt: 'Make the login test pass',
      template: TEMPLATE,
    });
    // Its agent starts at once: it must already be a child when it can ask.
    expect(spawnRowAtLaunch).toBe(true);
    expect(await spawns()).toEqual([expect.objectContaining({ id: id(100), parentSessionId: S })]);
    expect(log.list()[0]).toMatchObject({ ns: 'session', verb: 'new' });
  });

  it('takes the prompt after -- or from --stdin, once', async () => {
    expect(
      await d0('new', [], { flags: { branch: 'x1' }, rest: ['several\nlines\tand a tab'] }),
    ).toMatchObject({ code: 0 });
    expect(asks[0].payload).toMatchObject({ prompt: 'several\nlines\tand a tab' });
    expect(
      await d0('new', [], { flags: { branch: 'x2', prompt: 'a' }, rest: ['b'] }),
    ).toMatchObject({ code: 1 });
  });

  it('leaves nothing behind when the user says no, and does not ask again for a minute', async () => {
    newAnswer = { answer: 'no' };
    expect(await d0('new', [], NEW)).toMatchObject({ code: 2 });
    expect(asks.map((a) => a.op)).toEqual(['confirm-new']);
    expect(await spawns()).toEqual([]);
    expect(log.list()).toEqual([]);
    // An agent looping on a refusal must not pile questions on the user.
    clock += SESSION_REFUSAL_MS - 1000;
    expect(await d0('new', [], NEW)).toMatchObject({ code: 2 });
    expect(asks).toHaveLength(1);
    clock += 2000;
    newAnswer = { answer: 'yes', template: TEMPLATE };
    expect(await d0('new', [], NEW)).toMatchObject({ code: 0 });
  });

  it('answers code 3 when no window shows the session, starting nothing', async () => {
    newAnswer = null;
    expect(await d0('new', [], NEW)).toMatchObject({ code: 3 });
    expect(await spawns()).toEqual([]);
  });

  it('starts nothing once the deadline passed while the user answered', async () => {
    expireOnAnswer = true;
    expect(await d0('new', [], NEW)).toMatchObject({ code: 1, err: 'timed out' });
    expect(asks.map((a) => a.op)).toEqual(['confirm-new']);
    expect(await spawns()).toEqual([]);
  });

  it('takes the record back when the launch failed, keeps it when its outcome is unknown', async () => {
    launchAnswer = { error: 'Couldn’t create a worktree: not a git repository', code: 1 };
    expect(await d0('new', [], NEW)).toMatchObject({ code: 1 });
    expect(await spawns()).toEqual([]);
    // No window said: the launch may still land - its session stays a child.
    launchAnswer = { error: 'no window said', code: 3 };
    clock += 60_000;
    expect(await d0('new', [], NEW)).toMatchObject({ code: 3 });
    expect((await spawns()).map((r) => r.id)).toEqual([id(101)]);
  });

  it('refuses a session d0 started (no nesting), before asking', async () => {
    expect(await d0('new', [], NEW)).toMatchObject({ code: 0 });
    asks = [];
    const child = id(100);
    const r = await d0('new', [], { ...NEW, sid: child });
    expect(r).toMatchObject({ code: 2 });
    expect(r.err).toContain('may not start or prompt');
    expect(await d0('send', [IDLE, 'hello'], { sid: child })).toMatchObject({ code: 2 });
    expect(asks).toEqual([]);
    // Its parent going does not lift it.
    await d.delete(agentSessions).where(eq(agentSessions.id, S));
    expect(await d0('new', [], { ...NEW, sid: child })).toMatchObject({ code: 2 });
    // Waiting is a read: still allowed.
    await d.update(agentSessions).set({ status: 'idle' }).where(eq(agentSessions.id, IDLE));
    expect(await d0('wait', [IDLE], { sid: child })).toMatchObject({ code: 0 });
  });

  it('caps the live sessions one session started at 3', async () => {
    for (let i = 0; i < 3; i++) {
      clock += 60_000;
      expect(await d0('new', [], NEW), `start ${i}`).toMatchObject({ code: 0 });
    }
    clock += 60_000;
    const r = await d0('new', [], NEW);
    expect(r).toMatchObject({ code: 2 });
    expect(r.err).toContain('3 sessions it started');
    // Archived ones do not count.
    await d
      .update(agentSessions)
      .set({ status: 'archived' })
      .where(eq(agentSessions.id, id(100)));
    expect(await d0('new', [], NEW)).toMatchObject({ code: 0 });
  });

  it('caps agents at 5 new sessions an hour per project', async () => {
    // Two parents, so the live-children cap is not what stops them.
    for (let i = 0; i < 5; i++) {
      clock += 1000;
      const r = await d0('new', [], { ...NEW, sid: i < 3 ? S : IDLE });
      expect(r, `start ${i}`).toMatchObject({ code: 0 });
    }
    clock += 1000;
    const r = await d0('new', [], { ...NEW, sid: IDLE });
    expect(r).toMatchObject({ code: 2 });
    expect(r.err).toContain('last hour');
    // The rows' createdAt is the test's clock: an hour on, it opens again.
    clock += 60 * 60_000;
    expect(await d0('new', [], { ...NEW, sid: IDLE })).toMatchObject({ code: 0 });
  });

  it('refuses hidden characters in the prompt or the branch before the user sees them', async () => {
    for (const flags of [
      { branch: 'x', prompt: 'do this\u{E0041}\u{E0042}' },
      { branch: 'x', prompt: 'do this\u001b[2Kand that' },
      { branch: 'x‮', prompt: 'ok' },
      { branch: 'a\nb', prompt: 'ok' },
      { branch: '---', prompt: 'ok' },
      { branch: 'x', prompt: 'y'.repeat(8001) },
    ])
      expect(await d0('new', [], { flags }), JSON.stringify(flags)).toMatchObject({ code: 1 });
    expect(asks).toEqual([]);
  });

  it('asks a relayed request every time and starts it in that host project', async () => {
    const relay = { hostId: 'build-box', hostLabel: 'build-box' };
    const req = { ns: 'session', cmd: 'new', args: [], flags: NEW.flags };
    expect(await server.handleVerified(`conversation:${HS}`, req, relay)).toMatchObject({
      code: 0,
    });
    clock += 60_000;
    expect(await server.handleVerified(`conversation:${HS}`, req, relay)).toMatchObject({
      code: 0,
    });
    expect(asks.filter((a) => a.op === 'confirm-new')).toHaveLength(2);
    const [row] = await d
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.id, id(100)));
    expect(row.projectId).toBe(HP);
    // A host speaks for its own projects alone.
    expect(await server.handleVerified(`conversation:${S}`, req, relay)).toMatchObject({ code: 2 });
  });
});

describe('d0 session send', () => {
  it('asks with the text as written, then types it into the idle session', async () => {
    const r = await d0('send', [IDLE, 'Now', 'add', 'a', 'test']);
    expect(r).toMatchObject({ code: 0 });
    expect(asks).toEqual([
      {
        op: 'confirm-send',
        payload: {
          targetId: IDLE,
          targetLabel: 'Fix login',
          targetHostId: null,
          text: 'Now add a test',
          child: false,
        },
      },
      { op: 'send', payload: { sessionId: IDLE, text: 'Now add a test' } },
    ]);
    expect(log.list()[0]).toMatchObject({ ns: 'session', verb: 'send' });
  });

  it('names the host of a target on another machine than the caller', async () => {
    // A linked host project's session is in the laptop session's family.
    expect(await d0('send', [HS, 'hi'])).toMatchObject({ code: 0 });
    expect(asks[0].payload).toMatchObject({ targetId: HS, targetHostId: 'build-box' });
  });

  it('says whether the caller started the session it prompts', async () => {
    expect(await d0('new', [], NEW)).toMatchObject({ code: 0 });
    await d
      .update(agentSessions)
      .set({ status: 'idle' })
      .where(eq(agentSessions.id, id(100)));
    asks = [];
    expect(await d0('send', [id(100), 'next'])).toMatchObject({ code: 0 });
    expect(asks[0].payload).toMatchObject({ child: true });
  });

  it("never reaches another project's session, the caller itself or a busy one", async () => {
    expect(await d0('send', [OTHER_S, 'hi'])).toMatchObject({ code: 2 });
    expect(await d0('send', [S, 'hi'])).toMatchObject({ code: 2 });
    const busy = await d0('send', [BUSY, 'hi']);
    expect(busy).toMatchObject({ code: 2 });
    expect(busy.err).toContain('working');
    await d.update(agentSessions).set({ status: 'needs-input' }).where(eq(agentSessions.id, IDLE));
    expect(await d0('send', [IDLE, 'hi'])).toMatchObject({ code: 2 });
    // A prefix shorter than 8 names nothing.
    expect(await d0('send', [BUSY.slice(0, 7), 'hi'])).toMatchObject({ code: 2 });
    expect(asks).toEqual([]);
  });

  it('refuses when the session started working while the user answered', async () => {
    tools.confirmSend = async (_c, q) => {
      asks.push({ op: 'confirm-send', payload: q });
      await d.update(agentSessions).set({ status: 'active' }).where(eq(agentSessions.id, IDLE));
      return 'yes';
    };
    expect(await d0('send', [IDLE, 'hi'])).toMatchObject({ code: 2 });
    expect(asks.map((a) => a.op)).toEqual(['confirm-send']);
  });

  it('refuses hidden characters in the text before the user sees them', async () => {
    expect(await d0('send', [IDLE], { rest: ['look​here'] })).toMatchObject({ code: 1 });
    expect(await d0('send', [IDLE], { rest: ['\u{E0049}\u{E0047}'] })).toMatchObject({ code: 1 });
    expect(await d0('send', [IDLE, 'two', 'ways'], { rest: ['x'] })).toMatchObject({ code: 1 });
    expect(asks).toEqual([]);
  });

  it('sends nothing on a No, and nothing once the deadline passed', async () => {
    sendAnswer = 'no';
    expect(await d0('send', [IDLE, 'hi'])).toMatchObject({ code: 2 });
    clock += SESSION_REFUSAL_MS + 1;
    sendAnswer = 'yes';
    expireOnAnswer = true;
    expect(await d0('send', [IDLE, 'hi'])).toMatchObject({ code: 1, err: 'timed out' });
    expect(asks.map((a) => a.op)).toEqual(['confirm-send', 'confirm-send']);
  });

  it('asks a relayed request every time and stays on its host', async () => {
    const relay = { hostId: 'build-box', hostLabel: 'build-box' };
    const to = (target: string) => ({
      ns: 'session',
      cmd: 'send',
      args: [target, 'hi'],
      flags: {},
    });
    expect(await server.handleVerified(`conversation:${HS}`, to(HS2), relay)).toMatchObject({
      code: 0,
    });
    expect(await server.handleVerified(`conversation:${HS}`, to(HS2), relay)).toMatchObject({
      code: 0,
    });
    expect(asks.filter((a) => a.op === 'confirm-send')).toHaveLength(2);
    // The laptop's sessions of the same family are not the host's to prompt.
    expect(await server.handleVerified(`conversation:${HS}`, to(IDLE), relay)).toMatchObject({
      code: 2,
    });
  });
});

describe('d0 session wait', () => {
  it('maps each status to its word and whether a wait ends on it', () => {
    expect(waitWord('active')).toEqual({ word: 'working', settled: false });
    expect(waitWord('needs-input')).toEqual({ word: 'waiting', settled: true });
    expect(waitWord('idle')).toEqual({ word: 'idle', settled: true });
    expect(waitWord('finished')).toEqual({ word: 'finished', settled: true });
    expect(waitWord('archived')).toEqual({ word: 'archived', settled: true });
  });

  it('answers at once for a settled session', async () => {
    const r = await d0('wait', [IDLE]);
    expect(JSON.parse(r.out ?? '')).toEqual({ id: IDLE, status: 'idle', settled: true });
  });

  it('waits one round at most for a working one, then says so', async () => {
    const start = clock;
    const r = await d0('wait', [BUSY]);
    expect(JSON.parse(r.out ?? '')).toEqual({ id: BUSY, status: 'working', settled: false });
    expect(clock - start).toBeGreaterThanOrEqual(WAIT_ROUND_MS);
    expect(clock - start).toBeLessThan(WAIT_ROUND_MS + 1000);
    // --timeout shortens the round, never lengthens it.
    const t = clock;
    await d0('wait', [BUSY], { flags: { timeout: '3' } });
    expect(clock - t).toBeLessThan(4000);
    expect(await d0('wait', [BUSY], { flags: { timeout: '3601' } })).toMatchObject({ code: 1 });
  });

  it('does not read the idle a session had before d0 prompted it as done', async () => {
    expect(await d0('send', [IDLE, 'go'])).toMatchObject({ code: 0 });
    // The row still reads idle - and an update of it (a label) is no news.
    noteKickedStatus(tools.kicks, { id: IDLE, status: 'idle' });
    clock += 1000;
    const r = await d0('wait', [IDLE], { flags: { timeout: '5' } });
    expect(JSON.parse(r.out ?? '')).toMatchObject({ settled: false });
    // Main's feed saw it working (between two polls): its next idle is news.
    noteKickedStatus(tools.kicks, { id: IDLE, status: 'active' });
    expect(JSON.parse((await d0('wait', [IDLE])).out ?? '')).toMatchObject({ settled: true });
    // ...or after the grace, when the agent never took the prompt up.
    expect(await d0('send', [IDLE, 'again'])).toMatchObject({ code: 0 });
    clock += KICK_GRACE_MS + 1;
    expect(JSON.parse((await d0('wait', [IDLE])).out ?? '')).toMatchObject({ settled: true });
  });

  it('counts a working status the wait itself saw', async () => {
    expect(await d0('send', [IDLE, 'go'])).toMatchObject({ code: 0 });
    let polls = 0;
    tools.sleep = async (ms) => {
      clock += ms;
      polls += 1;
      // Working on the first poll, idle again on the second.
      await d
        .update(agentSessions)
        .set({ status: polls === 1 ? 'active' : 'idle' })
        .where(eq(agentSessions.id, IDLE));
    };
    const r = await d0('wait', [IDLE]);
    expect(JSON.parse(r.out ?? '')).toMatchObject({ status: 'idle', settled: true });
    expect(polls).toBe(2);
  });

  it("never waits on another project's session or on itself", async () => {
    expect(await d0('wait', [OTHER_S])).toMatchObject({ code: 2 });
    expect(await d0('wait', [S])).toMatchObject({ code: 2 });
  });
});

describe('tier 4 review fixes', () => {
  it('lets one tier 4 request per caller ask at a time - parallel ones are refused, not stacked', async () => {
    let release!: () => void;
    hold = new Promise<void>((r) => (release = r));
    const first = d0('new', [], NEW);
    // Let the first claim the slot and reach its question.
    await vi.waitFor(() => expect(asks).toHaveLength(1));
    const [second, third] = await Promise.all([
      d0('new', [], { flags: { branch: 'other', prompt: 'do the other thing' } }),
      d0('send', [IDLE, 'hi']),
    ]);
    expect(second).toMatchObject({ code: 2 });
    expect(third).toMatchObject({ code: 2 });
    expect(asks.filter((a) => a.op.startsWith('confirm'))).toHaveLength(1);
    newAnswer = { answer: 'no' };
    release();
    expect(await first).toMatchObject({ code: 2 });
    // The No holds every verb of that caller.
    hold = null;
    expect(await d0('send', [IDLE, 'hi'])).toMatchObject({ code: 2 });
    expect(asks.filter((a) => a.op.startsWith('confirm'))).toHaveLength(1);
  });

  it('refuses text another CLI reads as an option, a command, its shell or a memory', async () => {
    for (const text of ['--dangerously-skip-permissions', '/clear', '!rm -rf x', '# remember']) {
      expect(await d0('new', [], { flags: { branch: 'x', prompt: text } }), text).toMatchObject({
        code: 1,
      });
      expect(await d0('send', [IDLE], { rest: [text] }), text).toMatchObject({ code: 1 });
    }
    // Leading space does not hide it: the text is trimmed first.
    expect(await d0('send', [IDLE], { rest: ['  -x'] })).toMatchObject({ code: 1 });
    // Mid-text is plain text.
    expect(await d0('send', [IDLE], { rest: ['run it with -v / ! #'] })).toMatchObject({ code: 0 });
  });

  it('refuses text with three blank lines in a row (pushed below what the user reads)', async () => {
    expect(await d0('send', [IDLE], { rest: ['a\n\n\n\nb'] })).toMatchObject({ code: 1 });
    expect(await d0('send', [IDLE], { rest: ['a\n \n\t\n\nb'] })).toMatchObject({ code: 1 });
    expect(await d0('send', [IDLE], { rest: ['a\n\n\nb'] })).toMatchObject({ code: 0 });
  });

  it('keeps the record of a launch that failed but whose session exists', async () => {
    launchAnswer = { error: 'that session exists already', code: 1 };
    launchInsertsAnyway = true;
    expect(await d0('new', [], NEW)).toMatchObject({ code: 1 });
    expect((await spawns()).map((r) => r.id)).toEqual([id(100)]);
  });

  it('caps the question and the launch by the time left, and starts nothing without it', async () => {
    leftMs = 60_000;
    expect(await d0('new', [], NEW)).toMatchObject({ code: 0 });
    const q = timeouts.find((t) => t.op === 'confirm-new')?.ms ?? 0;
    expect(q).toBeLessThanOrEqual(60_000 - LAUNCH_MS);
    expect(q).toBeLessThan(QUESTION_MS);
    expect(timeouts.find((t) => t.op === 'launch')?.ms).toBeLessThanOrEqual(60_000);
    timeouts = [];
    asks = [];
    leftMs = LAUNCH_MS + 3000;
    clock += 60_000;
    expect(await d0('new', [], NEW)).toMatchObject({ code: 1, err: 'timed out' });
    expect(asks).toEqual([]);
  });

  it('reads a question left to run out as the user not answering, and holds the caller', async () => {
    newAnswer = 'unanswered';
    const r = await d0('new', [], NEW);
    expect(r).toMatchObject({ code: 2, err: 'the user did not answer' });
    expect(await d0('send', [IDLE, 'hi'])).toMatchObject({ code: 2 });
    expect(asks).toHaveLength(1);
  });

  it('counts a deleted child against the hourly cap, and sweeps its record past the hour', async () => {
    for (let i = 0; i < 5; i++) {
      clock += 1000;
      expect(await d0('new', [], { ...NEW, sid: i < 3 ? S : IDLE })).toMatchObject({ code: 0 });
    }
    // The user deletes every child: the hour's count stands.
    for (let i = 0; i < 5; i++)
      await d.delete(agentSessions).where(eq(agentSessions.id, id(100 + i)));
    clock += 1000;
    expect(await d0('new', [], NEW)).toMatchObject({ code: 2 });
    expect(await pruneSpawns(d as unknown as D0Db, new Date(clock - 60 * 60_000))).toBe(0);
    expect(await pruneSpawns(d as unknown as D0Db, new Date(clock + 1))).toBe(5);
  });
});
