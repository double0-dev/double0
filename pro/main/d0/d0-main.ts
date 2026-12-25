/**
 * Electron side of `d0`: the install
 * secret, the socket, the `d0` files on every terminal's PATH, the request
 * channel to the windows (`d0:agentRequest` / `d0:agentReply`), the activity
 * log, and the user's IPC. Moved here from browser/agent-main.ts, which keeps
 * the browser namespace's own window channel.
 *
 * The env names, the token's HMAC label and the socket's path are unchanged:
 * terminals the session daemon holds keep the env they
 * were spawned with, and a rename would cut every live one off.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import nodePath, { join } from 'node:path';
import { app, BrowserWindow, ipcMain, type IpcMainEvent, type WebContents } from 'electron';
import { eq, sql } from 'drizzle-orm';
import { keptFiles } from '../../../src/main/kept-files';
import { agentFilesRoot, ensurePrivateDir } from '../../../src/main/private-tmp';
import { getDb } from '../../../src/main/db/client';
import {
  broadcastDbChange,
  onSessionRowChanged,
  onSessionRowDeleted,
} from '../../../src/main/db/ipc';
import { agentSessions, projects, sessionLayouts } from '../../../src/main/db/schema';
import {
  localRuntime,
  NO_PROMPT_ENV,
  runtimeFor,
  runtimeOfHost,
  runtimeReady,
  type HostRuntime,
} from '../../../src/main/host-runtime';
import {
  addTerminalTap,
  agentTerminal,
  hasTerminal,
  routedTerminalIds,
  sessionIdOfPty,
  startUnownedTerminal,
  endUnownedSessionShells,
  terminalsReady,
  typeIntoTerminal,
} from '../../../src/main/terminal';
import { onPipelinesSnapshot, readJobLog } from '../pipelines/index';
import { createAutomations, TICK_MS, type RuleDockRun } from '../automations/automations';
import { announcedServers } from '../browser/servers';
import type { IpcRegistrar } from '../../../src/main/pro-ipc';
import { projectAgentTools } from '../db/schema';
import { insightsGlance } from '../usage-insights/start-insights';
import { usageHandler } from './namespaces/usage';
import { agentSocketPath, type RelayContext } from '../browser/agent-server';
import { AGENT_SOCKET_ENV, AGENT_TOKEN_ENV, tokenFor } from '../browser/agent-token';
import type { AgentBrowser } from '../browser/agent-main';
import type { D0Db } from './actions/commands';
import { createActivityLog, removedUserNamesIn, type D0ActivityEntry } from './d0-activity';
import { D0_CLI_SCRIPT, AGENT_INSTRUCTIONS } from './d0-cli';
import { writeD0Files } from './d0-files';
import { registerD0Ipc } from './d0-ipc';
import { D0Server, type D0Response } from './d0-server';
import { builtinToolRefusal } from '../builtin-tools';
import { handleCommands, type DockRunResult } from './namespaces/commands';
import { handleTasks } from './namespaces/tasks';
import {
  noteKickedStatus,
  sessionHandler,
  type Kick,
  type NewAnswer,
  type SessionAsk,
  type SessionsTools,
} from './namespaces/sessions';
import { pruneSpawns } from './actions/sessions';
import { actInOne, askInTurn } from './d0-asks';
import { proDeleteCascade } from '../db/cascade';
import {
  cachedBranchReader,
  workspaceHandlers,
  type NotifyOutcome,
  type TabCommandAnswer,
  type WindowResult,
  type WorkspaceTools,
} from './namespaces/workspace';
import { vetOpen } from './d0-open';
import { createTabRings } from './d0-tab-rings';
import type { D0Caller } from './d0-caller';
import type { AgentRequest } from '../browser/agent-request';
import { writeFile } from 'node:fs/promises';
import { handleDevice, type DeviceAnswer, type DeviceTools } from './namespaces/device';
import { deviceManager } from '../devices/start-devices';

type Setup = { secret: Buffer; socket: string };
let setup: Setup | null | undefined;

/** The install secret and socket path - computed once, synchronously. */
function ensureSetup(): Setup | null {
  if (setup !== undefined) return setup;
  try {
    // The file keeps the name it had when only the browser used it: every live terminal's token is made with it.
    const keyFile = join(app.getPath('userData'), 'browser-agent.key');
    let secret: Buffer;
    try {
      secret = readFileSync(keyFile);
      if (secret.length < 32) throw new Error('short');
    } catch {
      secret = randomBytes(32);
      writeFileSync(keyFile, secret, { mode: 0o600 });
    }
    const { path, dir } = agentSocketPath({
      userData: app.getPath('userData'),
      platform: process.platform,
      secret,
      shortTmpDir: '/tmp',
    });
    if (dir && process.getuid && !ensurePrivateDir(dir, process.getuid()))
      throw new Error('socket dir');
    setup = { secret, socket: path };
  } catch (err) {
    console.warn('[d0] not available:', err);
    setup = null;
  }
  return setup;
}

/** The install secret, when `d0` can run here at all. */
export function d0Secret(): Buffer | null {
  return ensureSetup()?.secret ?? null;
}

let instructionsFile: string | null = null;

/**
 * `d0` (and its script) in the private agent-files folder; null if it can't
 * be written. Every build on the machine shares the folder (the installed app
 * and `pnpm dev`): the script and the instructions are named by their
 * contents, so a build's launcher and settings name its own; the launcher is
 * the last writer's, and any build's client speaks to any build's socket.
 * Checked on every use (kept-files.ts): the folder is
 * swept under an app that stays open for days.
 */
const d0Dir = keptFiles(() => {
  const root = agentFilesRoot();
  if (!root) throw new Error('no private folder for the agent files');
  const files = writeD0Files({
    root,
    execPath: process.execPath,
    platform: process.platform,
    script: D0_CLI_SCRIPT,
    instructions: `${AGENT_INSTRUCTIONS}\n`,
  });
  instructionsFile = files.instructions;
  return { path: files.binDir, files: files.files };
});

/** The agent instructions file, when `d0` is on terminals' PATH. */
export function d0InstructionsPath(): string | null {
  const dir = ensureSetup() ? d0Dir() : null;
  return dir ? instructionsFile : null;
}

/** What a terminal's env gets: the socket, its token, and `d0` on PATH. */
export function d0TerminalEnv(ptyId: string): {
  env: Record<string, string>;
  binDir: string | null;
} {
  const s = ensureSetup();
  if (!s) return { env: {}, binDir: null };
  return {
    env: { [AGENT_SOCKET_ENV]: s.socket, [AGENT_TOKEN_ENV]: tokenFor(s.secret, ptyId) },
    binDir: d0Dir(),
  };
}

const ASK_TIMEOUT_MS = 15_000;
const NO_WINDOW =
  'no double0 window shows this session - open it there, then run the command again';
/** How long the user has to answer a question in the window (`d0 tab new -- <cmd>`). */
const CONFIRM_TIMEOUT_MS = 120_000;

/** What main asks a window about a session it shows (pro/renderer/d0/d0-bridge.ts). */
export type D0Ask =
  | 'resolve'
  | 'run-command'
  | 'open-file'
  | 'open-tab'
  | 'confirm-tab-command'
  | 'notify'
  | 'confirm-session-new'
  | 'launch-session'
  | 'confirm-session-send'
  | 'send-to-session'
  | 'rule-notify'
  | 'send-ci-log'
  | 'confirm-device'
  | 'open-device';

/** The asks that put a question on screen: withdrawn when main stops waiting. */
const QUESTIONS: ReadonlySet<D0Ask> = new Set([
  'confirm-tab-command',
  'confirm-session-new',
  'confirm-session-send',
  'confirm-device',
]);

/** The running dispatcher: its disposer, and the door for requests a host relayed. */
export type D0Main = {
  dispose: () => void;
  handleRelayed: (ptyId: string, req: AgentRequest, relay: RelayContext) => Promise<D0Response>;
};

/** The sessions whose saved layout has a tab on `ptyId` (a "+" tab no window shows). */
async function layoutSessionsOf(ptyId: string): Promise<string[]> {
  const db = await getDb();
  const needle = `%${JSON.stringify(ptyId)}%`;
  const rows = await db
    .select({ sessionId: sessionLayouts.sessionId, layout: sessionLayouts.layout })
    .from(sessionLayouts)
    .where(sql`${sessionLayouts.layout}::text like ${needle}`);
  return rows
    .filter((r) => {
      const tabs = (r.layout as { tabs?: Record<string, { ptyId?: unknown }> } | null)?.tabs;
      return !!tabs && Object.values(tabs).some((t) => t?.ptyId === ptyId);
    })
    .map((r) => r.sessionId);
}

export function startD0(deps: {
  /** The `agentTools` feature's registrar (the activity list, Undo, Keep). */
  ipc: IpcRegistrar;
  /** The window that shows terminal `ptyId` - or, for a chat agent, the windows that may. */
  ownerOf: (ptyId: string) => WebContents | WebContents[] | null;
  /** The windows that show a session. */
  sessionWindows: (sessionId: string) => WebContents[];
  /** The browser namespace (it keeps its own window channel). */
  browser: AgentBrowser | null;
  /** Whether a host answers now (a rule never parks a shell on one away). */
  hostOnline: (hostId: string) => boolean;
}): D0Main {
  const s = ensureSetup();
  const pending = new Map<
    string,
    { win: number; resolve: (v: unknown) => void; timer: NodeJS.Timeout }
  >();
  const onReply = (event: IpcMainEvent, payload: { reqId?: unknown; result?: unknown }): void => {
    const p = typeof payload?.reqId === 'string' ? pending.get(payload.reqId) : undefined;
    // Only the window asked may answer.
    if (!p || p.win !== event.sender.id) return;
    pending.delete(payload.reqId as string);
    clearTimeout(p.timer);
    p.resolve(payload.result ?? null);
  };

  ipcMain.on('d0:agentReply', onReply);
  /** One ask of one window; `timedOut` when it did not answer in time. */
  const askRaw = (
    win: WebContents,
    op: D0Ask,
    payload: Record<string, unknown>,
    timeoutMs = ASK_TIMEOUT_MS,
  ): Promise<{ timedOut: boolean; value: unknown }> =>
    new Promise((resolve) => {
      if (win.isDestroyed()) {
        resolve({ timedOut: false, value: null });
        return;
      }
      const reqId = randomUUID();
      const timer = setTimeout(() => {
        pending.delete(reqId);
        resolve({ timedOut: true, value: null });
        // A question left on screen after main stopped waiting would answer
        // nobody (and the next ask would stack another): withdraw it.
        if (QUESTIONS.has(op) && !win.isDestroyed())
          win.send('d0:agentRequest', { reqId: randomUUID(), op: 'cancel', of: reqId });
      }, timeoutMs);
      pending.set(reqId, {
        win: win.id,
        resolve: (value) => resolve({ timedOut: false, value }),
        timer,
      });
      win.send('d0:agentRequest', { reqId, op, ...payload });
    });
  const ask = async <T>(
    win: WebContents,
    op: D0Ask,
    payload: Record<string, unknown>,
    timeoutMs = ASK_TIMEOUT_MS,
  ): Promise<T | null> => {
    const r = await askRaw(win, op, payload, timeoutMs);
    return r.timedOut ? null : (r.value as T | null);
  };

  const windowsOf = (ptyId: string): WebContents[] => {
    const owner = deps.ownerOf(ptyId);
    return (Array.isArray(owner) ? owner : owner ? [owner] : []).filter((w) => !w.isDestroyed());
  };

  // The activity log, pushed to every window: the one showing the session
  // raises the toast, Settings lists it.
  const log = createActivityLog({ file: join(app.getPath('userData'), 'agent-activity.jsonl') });
  const push = (entry: D0ActivityEntry, kind: 'added' | 'changed'): void => {
    for (const w of BrowserWindow.getAllWindows())
      if (!w.isDestroyed()) w.webContents.send('d0:activity', { kind, entry });
  };
  const db = async (): Promise<D0Db> => (await getDb()) as unknown as D0Db;

  const runInDock = async (
    caller: { sessionId: string; windows: WebContents[] },
    command: { id: string; name: string; command: string; openPreview: boolean },
  ): Promise<DockRunResult> => {
    const wins = [...new Set([...caller.windows, ...deps.sessionWindows(caller.sessionId)])];
    for (const w of wins) {
      const answer = await ask<DockRunResult>(w, 'run-command', {
        sessionId: caller.sessionId,
        command,
      });
      if (answer && 'ptyId' in answer && typeof answer.ptyId === 'string') return answer;
      if (answer && 'error' in answer && typeof answer.error === 'string') return answer;
    }
    return {
      error: 'no double0 window shows this session - open it there, then run the command again',
      code: 3,
    };
  };

  // --- the workspace verbs -----------------------------------
  // The windows that show the caller's session: the terminal's own first.
  const windowsFor = (caller: D0Caller<WebContents>): WebContents[] =>
    [...new Set([...caller.windows, ...deps.sessionWindows(caller.sessionId)])].filter(
      (w) => !w.isDestroyed(),
    );
  /** Ask each window in turn; the first answer `pick` accepts wins. */
  const askEach = async <T>(
    wins: WebContents[],
    op: D0Ask,
    payload: Record<string, unknown>,
    pick: (answer: unknown) => answer is T,
    timeoutMs?: number,
  ): Promise<T | null> => {
    for (const w of wins) {
      const answer = await ask<unknown>(w, op, payload, timeoutMs);
      if (pick(answer)) return answer;
    }
    return null;
  };
  const isWindowResult = (a: unknown): a is WindowResult =>
    !!a &&
    typeof a === 'object' &&
    ((a as { ok?: unknown }).ok === true || typeof (a as { error?: unknown }).error === 'string');
  // Each `d0 tab new` tab's output, readable by its session alone.
  const rings = createTabRings();
  const offTap = addTerminalTap({
    data: (id, data) => rings.feed(id, data),
    gone: (id) => rings.gone(id),
  });
  const tabCommandsAllowed = new Set<string>();
  const tabCommandsRefused = new Map<string, number>();
  // `d0 sessions`' branches: one git run per folder every few seconds at most.
  const branchOf = cachedBranchReader(async (folder, hostId) => {
    const runtime = runtimeOfCaller(hostId);
    if (!runtime) return null;
    const r = await runtime.exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: folder,
      overlayEnv: { GIT_OPTIONAL_LOCKS: '0', ...NO_PROMPT_ENV },
      timeoutMs: 3000,
      maxStdout: 512,
    });
    const branch = r.code === 0 ? r.stdout.trim() : '';
    return branch && branch !== 'HEAD' ? branch : null;
  });
  /** The machine a session runs on: a host's runtime, or this one. */
  const runtimeOfCaller = (hostId: string | null): HostRuntime | null =>
    hostId ? runtimeOfHost(hostId) : localRuntime;
  /** Every terminal of a session main knows of: its named shells, its saved tabs, its d0 tabs. */
  const sessionPtyIds = async (sessionId: string): Promise<string[]> => {
    const ids = new Set(routedTerminalIds().filter((id) => sessionIdOfPty(id) === sessionId));
    const [row] = await (
      await getDb()
    )
      .select({ layout: sessionLayouts.layout })
      .from(sessionLayouts)
      .where(eq(sessionLayouts.sessionId, sessionId));
    const tabs = (row?.layout as { tabs?: Record<string, { ptyId?: unknown }> } | null)?.tabs;
    for (const t of Object.values(tabs ?? {})) if (typeof t?.ptyId === 'string') ids.add(t.ptyId);
    for (const id of rings.ofSession(sessionId)) ids.add(id);
    return [...ids];
  };
  const workspaceTools = async (): Promise<WorkspaceTools<WebContents>> => ({
    db: await db(),
    log: (input) => push(log.append(input), 'added'),
    vetOpen: async (caller, arg) => {
      await runtimeReady();
      const runtime = runtimeOfCaller(caller.hostId);
      if (!runtime) return { ok: false, code: 2, err: "this session's host is not known here" };
      return vetOpen(arg, caller.cwd, caller.hostId, {
        path: caller.hostId ? nodePath.posix : nodePath,
        realpath: (p) => runtime.realpath(p),
        isFile: async (p) => (await runtime.fs.stat(p)).isFile(),
        hostOfPath: (p) => runtimeFor(p).remote?.hostId ?? null,
      });
    },
    openFile: async (caller, file) =>
      (await askEach(
        windowsFor(caller),
        'open-file',
        { sessionId: caller.sessionId, callerPtyId: caller.ptyId, file },
        isWindowResult,
      )) ?? { error: NO_WINDOW, code: 3 },
    openTab: async (caller, tab) =>
      (await askEach(
        windowsFor(caller),
        'open-tab',
        { sessionId: caller.sessionId, callerPtyId: caller.ptyId, tab },
        isWindowResult,
      )) ?? { error: NO_WINDOW, code: 3 },
    confirmTabCommand: (caller, command) =>
      askEach(
        windowsFor(caller),
        'confirm-tab-command',
        {
          sessionId: caller.sessionId,
          callerPtyId: caller.ptyId,
          command,
          ...(caller.relay ? { hostLabel: caller.relay.hostLabel } : {}),
        },
        (a): a is TabCommandAnswer => a === 'once' || a === 'session' || a === 'no',
        CONFIRM_TIMEOUT_MS,
      ),
    notify: (caller, text) => {
      // The session's windows first (they know its agent); any window can
      // tell the user, though - the notification settings are the user's.
      const all = BrowserWindow.getAllWindows().map((w) => w.webContents);
      return askEach(
        [...new Set([...windowsFor(caller), ...all])].filter((w) => !w.isDestroyed()),
        'notify',
        {
          sessionId: caller.sessionId,
          callerPtyId: caller.ptyId,
          text,
          ...(caller.relay ? { hostLabel: caller.relay.hostLabel } : {}),
        },
        (a): a is NotifyOutcome =>
          a === 'shown' || a === 'watched' || a === 'off' || a === 'cooldown',
      );
    },
    rings,
    routed: hasTerminal,
    newPtyId: () => randomUUID(),
    shellPlatform: (c) => (c.hostId ? 'linux' : process.platform),
    branchOf,
    serversOf: async (caller) => announcedServers(await sessionPtyIds(caller.sessionId)),
    tabCommandsAllowed,
    tabCommandsRefused,
    hostOfFolder: async (folder) => {
      await runtimeReady();
      return runtimeFor(folder).remote?.hostId ?? null;
    },
    now: Date.now,
  });
  const workspace = workspaceHandlers(workspaceTools);

  // --- other agents' sessions ---------------------------------
  // The sessions `d0` started or prompted: main's row feed marks one busy
  // once it is seen working, so `wait` never reads the idle it had before.
  const kicks = new Map<string, Kick>();
  const offRows = onSessionRowChanged((row) => noteKickedStatus(kicks, row));
  // Records of sessions that are gone, once the hourly cap stops counting them.
  void db()
    .then((d) => pruneSpawns(d, new Date(Date.now() - 60 * 60_000)))
    .catch(() => undefined);
  const sessionAsking = new Set<string>();
  const sessionRefused = new Map<string, number>();
  /**
   * A tier 4 question: each window that shows the caller's session in turn,
   * until one answers - but one that let it run out (the user saw it) ends
   * it: no second window asks again. The window that answered is kept: the
   * launch goes there and nowhere else.
   */
  const askQuestion = async <T>(
    caller: D0Caller<WebContents>,
    op: D0Ask,
    payload: Record<string, unknown>,
    pick: (a: unknown) => a is T,
    timeoutMs: number,
  ): Promise<T | null | 'unanswered'> => {
    const out = await askInTurn(windowsFor(caller), (w) => askRaw(w, op, payload, timeoutMs), pick);
    if (out === null || out === 'unanswered') return out;
    answeredBy.set(caller, out.win);
    return out.value;
  };
  const answeredBy = new WeakMap<object, WebContents>();
  const hostOf = (caller: D0Caller<WebContents>) =>
    caller.relay ? { hostLabel: caller.relay.hostLabel } : {};
  const sessionsTools = async (): Promise<SessionsTools<WebContents>> => ({
    db: await db(),
    log: (input) => push(log.append(input), 'added'),
    confirmNew: (caller, q, timeoutMs) =>
      askQuestion(
        caller,
        'confirm-session-new',
        { sessionId: caller.sessionId, callerPtyId: caller.ptyId, ...q, ...hostOf(caller) },
        (a): a is NewAnswer =>
          !!a &&
          typeof a === 'object' &&
          ((a as { answer?: unknown }).answer === 'no' ||
            (a as { answer?: unknown }).answer === 'yes'),
        timeoutMs,
      ),
    launch: async (caller, plan, timeoutMs) => {
      // Only the window that answered: asked of a second one after the first
      // timed out, the launch could run twice.
      const win = answeredBy.get(caller);
      const unknown = {
        error:
          'no double0 window said whether the session started - see d0 sessions before trying again',
        code: 3 as const,
      };
      return actInOne(
        win && !win.isDestroyed() ? win : undefined,
        (w) =>
          askRaw(
            w,
            'launch-session',
            { sessionId: caller.sessionId, projectId: caller.projectId, launch: plan },
            timeoutMs,
          ),
        isWindowResult,
        unknown,
      );
    },
    confirmSend: (caller, q, timeoutMs) =>
      askQuestion(
        caller,
        'confirm-session-send',
        { sessionId: caller.sessionId, callerPtyId: caller.ptyId, ...q, ...hostOf(caller) },
        (a): a is SessionAsk => a === 'yes' || a === 'no',
        timeoutMs,
      ),
    send: async (caller, target, timeoutMs) => {
      // ONE window types: the target's own (it holds its layout), else the
      // one that answered the question. Never a second after a timeout.
      const win =
        deps.sessionWindows(target.sessionId).find((w) => !w.isDestroyed()) ??
        answeredBy.get(caller);
      if (!win || win.isDestroyed()) return { error: NO_WINDOW, code: 3 };
      const r = await askRaw(
        win,
        'send-to-session',
        { sessionId: target.sessionId, text: target.text },
        timeoutMs,
      );
      if (r.timedOut)
        return {
          error: 'no double0 window said whether the prompt went in - look before sending again',
          code: 3,
        };
      return isWindowResult(r.value) ? r.value : { error: NO_WINDOW, code: 3 };
    },
    asking: sessionAsking,
    refused: sessionRefused,
    kicks,
    newSessionId: () => randomUUID(),
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  });
  const session = sessionHandler(sessionsTools);

  // --- `d0 device` --------------------
  const deviceTools: Omit<DeviceTools<WebContents>, 'manager'> = {
    confirm: (caller, q) =>
      askEach(
        windowsFor(caller),
        'confirm-device',
        {
          sessionId: caller.sessionId,
          callerPtyId: caller.ptyId,
          device: { name: q.device.name, platform: q.device.platform, physical: q.device.physical },
          action: q.action,
          detail: q.detail ?? null,
          everyTime: q.everyTime,
        },
        (a): a is DeviceAnswer => a === 'once' || a === 'session' || a === 'no',
        CONFIRM_TIMEOUT_MS,
      ),
    showTab: async (caller, deviceId) => {
      await askEach(
        windowsFor(caller),
        'open-device',
        { sessionId: caller.sessionId, callerPtyId: caller.ptyId, deviceId },
        isWindowResult,
      );
    },
    allowed: new Map(),
    refused: new Map(),
    snapshots: new Map(),
    screenshotDir: () => {
      const dir = join(app.getPath('userData'), 'device-shots');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return dir;
    },
    writeFile: (path, data) => writeFile(path, data, { mode: 0o600 }),
    log: (input) => push(log.append(input), 'added'),
    now: Date.now,
  };
  const device = async (
    caller: D0Caller<WebContents>,
    req: AgentRequest,
    ctx: Parameters<typeof handleDevice>[3],
  ): Promise<D0Response> => {
    const manager = deviceManager();
    if (!manager) return { code: 3, err: 'devices are not available in double0 right now' };
    return handleDevice(caller, req, { ...deviceTools, manager }, ctx);
  };

  // --- the user's automations -----------------------------------
  // Rules fire through the same asks and actions `d0` uses, as `rule:<id>`.
  /** One window that shows the session: a rule's act goes to it alone, never on after a timeout. */
  const oneWindowOf = (sessionId: string): WebContents | null =>
    deps.sessionWindows(sessionId).find((w) => !w.isDestroyed()) ?? null;
  const anyWindow = (): WebContents | null =>
    BrowserWindow.getAllWindows()
      .map((w) => w.webContents)
      .find((w) => !w.isDestroyed()) ?? null;
  const automations = createAutomations({
    db,
    now: Date.now,
    log: (input) => push(log.append(input), 'added'),
    entries: () => log.list(Number.MAX_SAFE_INTEGER),
    runInDock: async (sessionId, command): Promise<RuleDockRun> => {
      const win = oneWindowOf(sessionId);
      if (!win) return null;
      const r = await askRaw(win, 'run-command', { sessionId, command });
      if (r.timedOut) return 'unknown';
      const answer = r.value as RuleDockRun;
      if (answer && typeof answer === 'object' && 'ptyId' in answer) return answer;
      if (answer && typeof answer === 'object' && typeof answer.error === 'string') return answer;
      // The window does not mount that session's dock: main starts the shell.
      return null;
    },
    startUnowned: async (opts) => {
      await terminalsReady();
      return startUnownedTerminal(opts);
    },
    hasTerminal,
    foregroundBusy: (id) => agentTerminal().foregroundBusy(id),
    typeInto: typeIntoTerminal,
    notify: async (sessionId, text) => {
      const wins = [...deps.sessionWindows(sessionId)];
      const any = anyWindow();
      if (any) wins.push(any);
      return askEach(
        [...new Set(wins)].filter((w) => !w.isDestroyed()),
        'rule-notify',
        { sessionId, text },
        (a): a is NotifyOutcome | 'sound' =>
          a === 'shown' || a === 'sound' || a === 'watched' || a === 'off' || a === 'cooldown',
      );
    },
    readJobLog: async (folder, jobId) => {
      const r = await readJobLog(folder, jobId);
      return 'log' in r && typeof r.log === 'string'
        ? { log: r.log, truncated: r.truncated === true }
        : { error: 'error' in r && typeof r.error === 'string' ? r.error : 'no log' };
    },
    sendCiLog: async (sessionId, send) => {
      // ONE window types: the session's own, else any - never a second one
      // after a timeout (the log could go in twice).
      const win = oneWindowOf(sessionId) ?? anyWindow();
      if (!win) return { error: 'no double0 window is open', code: 3 };
      const r = await askRaw(win, 'send-ci-log', { sessionId, ci: send }, 30_000);
      if (r.timedOut) return { error: 'no double0 window said whether it went in', code: 3 };
      return isWindowResult(r.value) ? r.value : { error: 'no window could send it', code: 3 };
    },
    hostOnline: deps.hostOnline,
    sessionsOfPty: async (ptyId) => {
      const own = sessionIdOfPty(ptyId) ?? (ptyId.startsWith('chat:') ? ptyId.slice(5) : null);
      return own ? [own] : layoutSessionsOf(ptyId);
    },
    headOf: async (folder, hostId) => {
      const runtime = runtimeOfCaller(hostId);
      if (!runtime) return null;
      const git = (args: string[]) =>
        runtime.exec('git', args, {
          cwd: folder,
          overlayEnv: { GIT_OPTIONAL_LOCKS: '0', ...NO_PROMPT_ENV },
          timeoutMs: 3000,
          maxStdout: 512,
        });
      const [branch, head, upstream] = await Promise.all([
        git(['rev-parse', '--abbrev-ref', 'HEAD']),
        git(['rev-parse', 'HEAD']),
        git(['rev-parse', '@{u}']),
      ]);
      const name = branch.code === 0 ? branch.stdout.trim() : '';
      const sha = head.code === 0 ? head.stdout.trim() : '';
      if (!name || name === 'HEAD' || !sha) return null;
      return {
        branch: name,
        head: sha,
        upstream: upstream.code === 0 ? upstream.stdout.trim() || null : null,
      };
    },
  });
  void automations.start().catch((err) => console.warn('[automations] start failed:', err));
  const offAutomationRows = onSessionRowChanged((row, meta) => {
    void automations.onSessionRow(row, meta).catch(() => undefined);
    // An archived session's shells main started and no view adopted go with it.
    if ((row as { status?: unknown } | null)?.status === 'archived') {
      const sid = (row as { id?: unknown }).id;
      if (typeof sid === 'string') endUnownedSessionShells(sid);
    }
  });
  const offAutomationDeletes = onSessionRowDeleted((id) => {
    automations.onSessionGone(id);
    // Nobody would ever close a deleted session's shells no view adopted.
    endUnownedSessionShells(id);
  });
  // A turn that ends as one of the session's terminals does (a tab closed,
  // Stop all) is that ending, not a finished turn.
  const offAutomationTap = addTerminalTap({ gone: (id) => automations.onTerminalGone(id) });
  const offAutomationCi = onPipelinesSnapshot((root, snapshot) => {
    void automations
      .onPipelines(root, snapshot.context.provider, snapshot.pipelines)
      .catch(() => undefined);
  });
  const automationTick = setInterval(() => {
    void automations.tick().catch(() => undefined);
  }, TICK_MS);
  automationTick.unref?.();

  const browser = deps.browser;
  const server = s
    ? new D0Server<WebContents, RelayContext>({
        secret: s.secret,
        browser: browser ? (ptyId, req, relay) => browser.handle(ptyId, req, relay) : null,
        turnedOff: builtinToolRefusal,
        caller: {
          windowsOf,
          askSession: (win, ptyId) =>
            ask<{ sessionId: string; projectId?: string | null }>(win, 'resolve', { ptyId }),
          layoutSessionsOf,
          sessionRow: async (sessionId) => {
            const [row] = await (
              await getDb()
            )
              .select({
                id: agentSessions.id,
                projectId: agentSessions.projectId,
                rootPath: agentSessions.rootPath,
                worktreePath: agentSessions.worktreePath,
              })
              .from(agentSessions)
              .where(eq(agentSessions.id, sessionId));
            return row ?? null;
          },
          projectRow: async (projectId) => {
            const [row] = await (
              await getDb()
            )
              .select({ id: projects.id, hostId: projects.hostId, path: projects.path })
              .from(projects)
              .where(eq(projects.id, projectId));
            return row ?? null;
          },
        },
        agentTools: async (projectId) => {
          const [row] = await (
            await getDb()
          )
            .select()
            .from(projectAgentTools)
            .where(eq(projectAgentTools.id, projectId));
          return row ?? null;
        },
        handlers: {
          commands: async (caller, req, ctx) =>
            handleCommands(
              caller,
              req,
              {
                db: await db(),
                broadcast: broadcastDbChange,
                log: (input) => push(log.append(input), 'added'),
                runInDock,
                shellPlatform: (c) => (c.hostId ? 'linux' : process.platform),
                removedUserNames: (projectId) =>
                  removedUserNamesIn(log.list(Number.MAX_SAFE_INTEGER), projectId),
              },
              ctx,
            ),
          tasks: async (caller, req, ctx) =>
            handleTasks(
              caller,
              req,
              {
                db: await db(),
                broadcast: broadcastDbChange,
                log: (input) => push(log.append(input), 'added'),
              },
              ctx,
            ),
          ...workspace,
          session,
          device,
          // What this session has cost: the insights' index, read only.
          usage: usageHandler({
            rows: async () => {
              const d = await db();
              const [projectRows, sessionRows] = await Promise.all([
                d
                  .select({
                    id: projects.id,
                    name: projects.name,
                    path: projects.path,
                    hostId: projects.hostId,
                    linkedProjectId: projects.linkedProjectId,
                  })
                  .from(projects),
                d
                  .select({
                    id: agentSessions.id,
                    projectId: agentSessions.projectId,
                    worktreePath: agentSessions.worktreePath,
                    rootPath: agentSessions.rootPath,
                  })
                  .from(agentSessions),
              ]);
              return { projects: projectRows, sessions: sessionRows };
            },
            glance: insightsGlance,
          }),
        },
      })
    : null;
  if (s && server) {
    if (process.platform !== 'win32' && existsSync(s.socket)) rmSync(s.socket, { force: true });
    server
      .listen(s.socket)
      .then(() => {
        if (process.platform !== 'win32') chmodSync(s.socket, 0o600);
      })
      .catch((err) => console.warn('[d0] socket failed:', err));
  }
  const disposeIpc = registerD0Ipc(deps.ipc, {
    log,
    db,
    broadcast: broadcastDbChange,
    pushChanged: (entry) => push(entry, 'changed'),
    cascade: proDeleteCascade,
  });
  return {
    dispose: () => {
      server?.close();
      offTap();
      offRows();
      offAutomationRows();
      offAutomationDeletes();
      offAutomationTap();
      offAutomationCi();
      clearInterval(automationTick);
      disposeIpc();
      ipcMain.removeListener('d0:agentReply', onReply);
      for (const p of pending.values()) clearTimeout(p.timer);
      pending.clear();
    },
    handleRelayed: (ptyId, req, relay) =>
      server
        ? server.handleVerified(ptyId, req, relay)
        : Promise.resolve({ code: 3, err: 'd0 is not available in double0' }),
  };
}
