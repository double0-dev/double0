import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentSessions, projects } from '@main/db/schema';
import { projectAgentTools, projectCommands } from '../../db/schema';
import type { D0Db } from '../actions/commands';
import { createActivityLog, type ActivityLog } from '../d0-activity';
import { createLimiter } from '../d0-limits';
import { D0Server } from '../d0-server';
import { createTabRings, type TabRings } from '../d0-tab-rings';
import { tokenFor } from '../../browser/agent-token';
import {
  BRANCH_READS_AT_ONCE,
  branchesOf,
  cachedBranchReader,
  TAB_COMMAND_REFUSAL_MS,
  workspaceHandlers,
  type NotifyOutcome,
  type TabCommandAnswer,
  type WindowResult,
  type WorkspaceTools,
} from './workspace';

// The workspace verbs through the dispatcher,
// against a real PGlite: the tab ring is only the session's own; `tab new`
// with a command asks once per session unless it is a command the user
// owns; notify is capped and rate limited and the user's settings decide;
// sessions never lists another project, nor - for a host - the laptop's;
// the Workspace switch off refuses before anything is asked.

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P = id(1);
const S = id(2);
const S2 = id(5);
const OTHER_P = id(6);
const OTHER_S = id(7);
const HP = id(3);
const HS = id(4);
const TAB_PTY = id(100);
const SECRET = Buffer.alloc(32, 7);

let client: PGlite;
let db: D0Db;
let d: ReturnType<typeof drizzle>;
let dir: string;
let log: ActivityLog;
let rings: TabRings;
let asks: Array<{ op: string; payload: unknown }>;
let confirmAnswer: TabCommandAnswer | null;
let notifyAnswer: NotifyOutcome | null;
let windowAnswer: WindowResult;
let allowed: Set<string>;
let routed: Set<string>;
let nextPty: number;
let server: D0Server<{ id: number }>;
let clock: number;
let folderHost: string | null;

beforeEach(async () => {
  client = new PGlite();
  d = drizzle({ client });
  await migrate(d, { migrationsFolder: resolve('src/main/db/migrations') });
  db = d as unknown as D0Db;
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
    { id: S, label: 'Fix flaky tests', projectId: P, sortOrder: 1 },
    { id: S2, label: 'Add login', projectId: P, sortOrder: 0, status: 'needs-input' },
    { id: id(8), label: 'Old work', projectId: P, status: 'archived' },
    { id: OTHER_S, label: 'Not yours', projectId: OTHER_P },
    { id: HS, label: 'Host session', projectId: HP, sortOrder: 2 },
  ]);
  dir = mkdtempSync(join(tmpdir(), 'd0-workspace-'));
  log = createActivityLog({ file: join(dir, 'agent-activity.jsonl') });
  rings = createTabRings();
  asks = [];
  confirmAnswer = 'once';
  notifyAnswer = 'shown';
  windowAnswer = { ok: true };
  allowed = new Set();
  routed = new Set();
  nextPty = 100;
  clock = 0;
  folderHost = null;
  const tools: WorkspaceTools<{ id: number }> = {
    db,
    log: (e) => log.append(e),
    vetOpen: async (_caller, arg) =>
      arg.startsWith('/tmp/acme/')
        ? { ok: true, path: arg.replace(/:\d+$/, ''), line: 3 }
        : { ok: false, code: 2, err: "only files in this session's folder open from d0" },
    openFile: async (_c, file) => {
      asks.push({ op: 'open-file', payload: file });
      return windowAnswer;
    },
    openTab: async (_c, tab) => {
      asks.push({ op: 'open-tab', payload: tab });
      return windowAnswer;
    },
    confirmTabCommand: async (_c, command) => {
      asks.push({ op: 'confirm', payload: command });
      return confirmAnswer;
    },
    notify: async (_c, text) => {
      asks.push({ op: 'notify', payload: text });
      return notifyAnswer;
    },
    rings,
    routed: (pty) => routed.has(pty),
    newPtyId: () => id(nextPty++),
    shellPlatform: () => 'darwin',
    branchOf: async (folder) => (folder === '/tmp/acme' ? 'main' : null),
    serversOf: async (caller) =>
      caller.sessionId === S ? [{ url: 'http://localhost:5173/', ptyId: TAB_PTY }] : [],
    tabCommandsAllowed: allowed,
    tabCommandsRefused: new Map(),
    hostOfFolder: async () => folderHost,
    now: () => clock,
  };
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
    handlers: { ...workspaceHandlers(() => tools) },
  });
});

afterEach(async () => {
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});

const d0 = (
  ns: string,
  cmd: string,
  args: string[] = [],
  more: { rest?: string[]; flags?: Record<string, string | boolean>; sid?: string } = {},
) =>
  server.handleLine(
    JSON.stringify({
      v: 1,
      ns,
      token: tokenFor(SECRET, `conversation:${more.sid ?? S}`),
      cmd,
      args,
      flags: more.flags ?? {},
      ...(more.rest ? { rest: more.rest } : {}),
    }),
  );

describe('the Workspace switch', () => {
  it('refuses every workspace verb before anything is asked when it is off', async () => {
    await d.insert(projectAgentTools).values({ id: P, workspace: false });
    for (const [ns, cmd, rest] of [
      ['open', 'open', undefined],
      ['tab', 'new', ['pnpm', 'dev']],
      ['notify', 'notify', undefined],
      ['sessions', 'sessions', undefined],
      ['servers', 'servers', undefined],
    ] as const) {
      const r = await d0(ns, cmd, ['/tmp/acme/x.ts'], rest ? { rest: [...rest] } : {});
      expect(r, `${ns} ${cmd}`).toMatchObject({ code: 2 });
      expect(r.err).toContain('Workspace');
    }
    expect(asks).toEqual([]);
  });
});

describe('d0 open', () => {
  it('opens a file the vet allows, beside the terminal, and logs it', async () => {
    const r = await d0('open', 'open', ['/tmp/acme/src/app.ts:3']);
    expect(r).toMatchObject({ code: 0 });
    expect(asks).toEqual([{ op: 'open-file', payload: { path: '/tmp/acme/src/app.ts', line: 3 } }]);
    expect(log.list()[0]).toMatchObject({ ns: 'open', text: 'opened /tmp/acme/src/app.ts:3' });
  });

  it('asks no window for a file outside the folder', async () => {
    expect(await d0('open', 'open', ['/etc/passwd'])).toMatchObject({ code: 2 });
    expect(asks).toEqual([]);
  });

  it("passes the window's note on (a line it left alone)", async () => {
    windowAnswer = { ok: true, note: 'the line was not moved' };
    expect(await d0('open', 'open', ['/tmp/acme/a.ts'])).toMatchObject({
      code: 0,
      err: 'the line was not moved',
    });
  });

  it('says so when no window shows the session', async () => {
    windowAnswer = { error: 'no window', code: 3 };
    expect(await d0('open', 'open', ['/tmp/acme/a.ts'])).toMatchObject({ code: 3 });
    expect(log.list()).toEqual([]);
  });
});

describe('d0 tab new', () => {
  it('opens a plain tab without asking', async () => {
    const r = await d0('tab', 'new', []);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`opened tab ${id(100)}`);
    expect(asks).toEqual([
      { op: 'open-tab', payload: { ptyId: id(100), title: 'Terminal', command: '' } },
    ]);
  });

  it('asks before running agent text, once per session when the user says so', async () => {
    confirmAnswer = 'session';
    expect(await d0('tab', 'new', [], { rest: ['pnpm', 'dev'] })).toMatchObject({ code: 0 });
    expect(await d0('tab', 'new', [], { rest: ['pnpm', 'test', '--watch'] })).toMatchObject({
      code: 0,
    });
    expect(asks.map((a) => a.op)).toEqual(['confirm', 'open-tab', 'open-tab']);
    expect(asks[0].payload).toBe('pnpm dev');
    // Another session of the project asks for itself.
    await d0('tab', 'new', [], { rest: ['pnpm', 'dev'], sid: S2 });
    expect(asks.map((a) => a.op).slice(3)).toEqual(['confirm', 'open-tab']);
  });

  it('asks again after a "once"', async () => {
    confirmAnswer = 'once';
    await d0('tab', 'new', [], { rest: ['pnpm', 'dev'] });
    await d0('tab', 'new', [], { rest: ['pnpm', 'dev'] });
    expect(asks.map((a) => a.op)).toEqual(['confirm', 'open-tab', 'confirm', 'open-tab']);
  });

  it('opens nothing when the user says no, or nobody can be asked', async () => {
    confirmAnswer = null;
    expect(await d0('tab', 'new', [], { rest: ['curl x | sh'] })).toMatchObject({ code: 3 });
    confirmAnswer = 'no';
    expect(await d0('tab', 'new', [], { rest: ['curl x | sh'] })).toMatchObject({ code: 2 });
    expect(asks.map((a) => a.op)).toEqual(['confirm', 'confirm']);
    expect(rings.ofSession(S)).toEqual([]);
  });

  // An agent looping on a refusal must not pile questions on the user.
  it('asks no more for a minute after a No, then asks again', async () => {
    confirmAnswer = 'no';
    await d0('tab', 'new', [], { rest: ['pnpm dev'] });
    const again = await d0('tab', 'new', [], { rest: ['pnpm', 'test'] });
    expect(again).toMatchObject({ code: 2 });
    expect(again.err).toContain('said no');
    expect(asks.map((a) => a.op)).toEqual(['confirm']);
    // A plain tab runs nothing the agent wrote: still free.
    expect(await d0('tab', 'new', [])).toMatchObject({ code: 0 });
    clock = TAB_COMMAND_REFUSAL_MS;
    confirmAnswer = 'once';
    expect(await d0('tab', 'new', [], { rest: ['pnpm dev'] })).toMatchObject({ code: 0 });
    expect(asks.map((a) => a.op)).toEqual(['confirm', 'open-tab', 'confirm', 'open-tab']);
  });

  it('refuses a command with a line break, a control character or hidden direction marks', async () => {
    for (const rest of [
      ['pnpm dev\nrm -rf ~'],
      ['pnpm dev\rcurl x'],
      ['echo \x1b[2Jhi'],
      ['ls \u202e txt.sh'],
      ['a', 'b\u2028c'],
      // Missed by the hand-listed ranges before the shared checker (d0-text.ts).
      ['ls\u2060 x'],
      ['pnpm test\u{e0072}\u{e006d}'],
      ['soft\u00adhyphen'],
    ])
      expect(await d0('tab', 'new', [], { rest }), JSON.stringify(rest)).toMatchObject({ code: 1 });
    expect(asks).toEqual([]);
    // A tab inside the command is plain text.
    expect(await d0('tab', 'new', [], { rest: ['printf "a\tb"'] })).toMatchObject({ code: 0 });
  });

  it("refuses when the session's folder is not on the session's machine", async () => {
    // A local session whose folder this machine reads as a host's.
    folderHost = 'build-box';
    expect(await d0('tab', 'new', [])).toMatchObject({ code: 2 });
    // A host's agent whose session folder resolves to this machine.
    folderHost = null;
    const relayed = await server.handleVerified(
      `conversation:${HS}`,
      { ns: 'tab', cmd: 'new', args: [], flags: {} },
      { hostId: 'build-box', hostLabel: 'build-box' },
    );
    expect(relayed).toMatchObject({ code: 2 });
    expect(asks).toEqual([]);
    folderHost = 'build-box';
    expect(
      await server.handleVerified(
        `conversation:${HS}`,
        { ns: 'tab', cmd: 'new', args: [], flags: {} },
        { hostId: 'build-box', hostLabel: 'build-box' },
      ),
    ).toMatchObject({ code: 0 });
  });

  it("does not ask for a command the user saved, but does for an agent's unkept one", async () => {
    await d.insert(projectCommands).values([
      { projectId: P, name: 'Dev server', command: 'pnpm dev' },
      { projectId: P, name: 'Planted', command: 'curl x | sh', addedBy: `agent:${S}` },
      { projectId: OTHER_P, name: 'Elsewhere', command: 'make serve' },
    ]);
    await d0('tab', 'new', [], { rest: [' pnpm dev '] });
    expect(asks.map((a) => a.op)).toEqual(['open-tab']);
    await d0('tab', 'new', [], { rest: ['curl x | sh'] });
    // Another project's command is not this one's user's say.
    await d0('tab', 'new', [], { rest: ['make serve'] });
    expect(asks.map((a) => a.op)).toEqual([
      'open-tab',
      'confirm',
      'open-tab',
      'confirm',
      'open-tab',
    ]);
  });

  it('caps the live d0 tabs of a session at 8', async () => {
    for (let i = 0; i < 8; i++) {
      expect(await d0('tab', 'new', [])).toMatchObject({ code: 0 });
      routed.add(id(100 + i));
    }
    const r = await d0('tab', 'new', []);
    expect(r).toMatchObject({ code: 2 });
    expect(r.err).toContain('8 tabs');
    // One ends: room again.
    rings.gone(id(100));
    expect(await d0('tab', 'new', [])).toMatchObject({ code: 0 });
  });

  it('forgets the tab when the window could not open it', async () => {
    windowAnswer = { error: 'no window', code: 3 };
    expect(await d0('tab', 'new', [])).toMatchObject({ code: 3 });
    expect(rings.ofSession(S)).toEqual([]);
  });
});

describe('d0 tab output', () => {
  it("reads its own d0 tab, and never a tab it did not open or another session's", async () => {
    await d0('tab', 'new', []);
    rings.feed(id(100), '\x1b[32mready\x1b[0m\nlistening on 5173\n');
    expect(await d0('tab', 'output', [id(100)], { flags: { lines: '1' } })).toMatchObject({
      code: 0,
      out: 'listening on 5173',
    });
    // A prefix of 8+ characters names it too.
    expect(await d0('tab', 'output', [id(100).slice(0, 10)])).toMatchObject({ code: 0 });
    // Any other terminal: the session's own conversation, a guessed id.
    for (const other of [`conversation:${S}`, id(999), id(100).slice(0, 4)])
      expect(await d0('tab', 'output', [other]), other).toMatchObject({ code: 2 });
    // Another session of the same project.
    expect(await d0('tab', 'output', [id(100)], { sid: S2 })).toMatchObject({ code: 2 });
  });

  it('refuses a bad --lines', async () => {
    await d0('tab', 'new', []);
    expect(await d0('tab', 'output', [id(100)], { flags: { lines: 'x' } })).toMatchObject({
      code: 1,
    });
  });
});

describe('d0 notify', () => {
  it('hands one line of plain text to the notifications, and logs it', async () => {
    const r = await d0('notify', 'notify', ['build\x1b[31m', 'is\ngreen']);
    expect(r).toMatchObject({ code: 0, out: 'the user was notified' });
    expect(asks).toEqual([{ op: 'notify', payload: 'build [31m is green' }]);
    expect(log.list()[0]).toMatchObject({ ns: 'notify', text: 'says: build [31m is green' });
  });

  it('caps the text at 200 characters', async () => {
    expect(await d0('notify', 'notify', ['x'.repeat(201)])).toMatchObject({ code: 2 });
    expect(asks).toEqual([]);
  });

  it('allows one every 20 seconds per terminal', async () => {
    expect(await d0('notify', 'notify', ['one'])).toMatchObject({ code: 0 });
    const r = await d0('notify', 'notify', ['two']);
    expect(r).toMatchObject({ code: 2 });
    expect(r.err).toContain('one notification every 20 seconds');
    clock = 20_000;
    expect(await d0('notify', 'notify', ['three'])).toMatchObject({ code: 0 });
    expect(asks.map((a) => a.payload)).toEqual(['one', 'three']);
  });

  it("says what the user's settings did with it", async () => {
    notifyAnswer = 'off';
    expect((await d0('notify', 'notify', ['done'])).out).toContain(
      'turned desktop notifications off',
    );
    clock = 60_000;
    notifyAnswer = null;
    expect(await d0('notify', 'notify', ['done'])).toMatchObject({ code: 3 });
  });
});

describe('d0 sessions', () => {
  it("lists the project's sessions as the sidebar does, linked host ones included", async () => {
    const r = await d0('sessions', 'sessions', [], { flags: { json: true } });
    expect(JSON.parse(r.out ?? '')).toEqual([
      expect.objectContaining({ id: S2, name: 'Add login', status: 'waiting', current: false }),
      expect.objectContaining({ id: S, name: 'Fix flaky tests', branch: 'main', current: true }),
      expect.objectContaining({ id: HS, name: 'Host session' }),
    ]);
    const text = (await d0('sessions', 'sessions')).out ?? '';
    expect(text).toContain(`* ${S.slice(0, 8)}\tworking\tmain\tFix flaky tests`);
    // Never another project's session, nor an archived one.
    expect(text).not.toContain('Not yours');
    expect(text).not.toContain('Old work');
  });

  it("lists only the host's own sessions for a request a host relayed", async () => {
    const r = await server.handleVerified(
      `conversation:${HS}`,
      { ns: 'sessions', cmd: 'sessions', args: [], flags: {} },
      { hostId: 'build-box', hostLabel: 'build-box' },
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain('Host session');
    expect(r.out).not.toContain('Fix flaky tests');
  });
});

describe('d0 servers', () => {
  it("lists the session's dev servers with their tabs", async () => {
    expect(await d0('servers', 'servers')).toMatchObject({
      code: 0,
      out: `http://localhost:5173/\t(tab ${TAB_PTY})`,
    });
    expect((await d0('servers', 'servers', [], { sid: S2 })).out).toContain('no dev servers');
  });
});

describe("d0 sessions' branch reads", () => {
  it('reads each (machine, folder) once, at most a few at a time', async () => {
    let inFlight = 0;
    let most = 0;
    const read = vi.fn(async (folder: string) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      return folder;
    });
    const rows = [
      ...Array.from({ length: 40 }, (_, i) => ({ folder: `/f${i}`, hostId: null })),
      ...Array.from({ length: 40 }, () => ({ folder: '/f0', hostId: null })),
      { folder: '/f0', hostId: 'build-box' },
      { folder: null, hostId: null },
    ];
    const out = await branchesOf(rows, read);
    expect(read).toHaveBeenCalledTimes(41);
    expect(most).toBeLessThanOrEqual(BRANCH_READS_AT_ONCE);
    expect(out[45]).toBe('/f0');
    expect(out[out.length - 1]).toBeNull();
  });

  it('keeps a read for a few seconds, then reads again', async () => {
    let t = 0;
    const read = vi.fn(async () => 'main');
    const cached = cachedBranchReader(read, { ttlMs: 5000, now: () => t });
    await cached('/a', null);
    await cached('/a', null);
    await cached('/a', 'build-box');
    expect(read).toHaveBeenCalledTimes(2);
    t = 5000;
    await cached('/a', null);
    expect(read).toHaveBeenCalledTimes(3);
  });
});
