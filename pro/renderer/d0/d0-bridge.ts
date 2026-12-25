// `d0` in the window: main
// asks the window that shows a session which session a "+" tab belongs to
// (`resolve`), to run a saved command in its Commands dock (`run-command`),
// to open a file or a terminal tab beside the agent (`open-file`,
// `open-tab`), to ask the user whether an agent may run commands in tabs
// (`confirm-tab-command`), to hand an agent's word to the user's
// notifications (`notify`), to ask the user whether an agent may
// start or prompt another session and then do it (`confirm-session-new`,
// `launch-session`, `confirm-session-send`, `send-to-session`), and
// to tell the user what one of their rules saw or hand a failed CI run's
// logs to a session's agent (`rule-notify`, `send-ci-log`). Each mounted session's dock registers what it
// knows here; the browser's own asks stay in browser/agent-bridge.ts. Main
// never trusts an answer alone: it checks it against the database rows.
// Nothing here moves the keyboard or raises a window (d0-placement.ts).

import { choiceDialog } from '@renderer/components/ui/confirm-dialog';
import type { WorkspaceLayoutContextValue } from '@renderer/lib/workspace/layout-context';
import { requestEditorReveal } from '@renderer/lib/workspace/editor-reveal';
import { setOneShotCommand } from '@renderer/lib/session/setup';
import { agentSessionsCollection, projectsCollection } from '@renderer/lib/collections';
import { getKnownSessionLayout } from '@renderer/lib/session/bridge';
import { initialLayout } from '@renderer/lib/workspace/layout';
import { sanitizeWorktreeName } from '@renderer/lib/git/branch-name';
import { resizeKindNow } from '@renderer/lib/terminal/shared-grid';
import { LOCAL_OWNER } from '@renderer/lib/local-user';
import { agentNameFor, sessionOfPty } from '../browser/agent-bridge';
import { hasHidden } from '../../main/d0/d0-text';
import { signalAgentNotice, signalRuleNotice } from '../notifications/notifications';
import { openFileActions, openKindTabActions, openTabActions } from './d0-placement';
import { deviceOfTab, setDeviceOfTab } from '../devices/device-tabs';
import { DEVICE_TAB_KIND } from '../devices/device-kind';

/** What a dock answers to a run (pro/main/d0/namespaces/commands.ts › DockRunResult). */
export type DockRun = { ptyId: string; already: boolean } | { error: string; code?: 1 | 2 | 3 };

export type D0Command = { id: string; name: string; command: string; openPreview: boolean };

export type D0Session = {
  sessionId: string;
  projectId: string | null;
  /** The session's layout tabs, by id (their terminals and titles). */
  tabs: () => Record<string, { title: string; ptyId?: string }>;
  /** Run a saved command in this session's dock (shown, never focused). */
  runCommand: (cmd: D0Command) => Promise<DockRun>;
  /** The session's workspace (its layout and dispatch), to open files and tabs in. */
  workspace?: () => Pick<WorkspaceLayoutContextValue, 'layout' | 'dispatch'> | null;
};

/** What a window answers to `open-file` / `open-tab` (pro/main/d0/namespaces/workspace.ts › WindowResult). */
export type D0WindowResult = { ok: true; note?: string } | { error: string; code?: 1 | 2 | 3 };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What main asks (pro/preload/d0.ts › D0AgentRequest), read defensively. */
type D0Request = {
  reqId: string;
  op: string;
  ptyId?: unknown;
  sessionId?: unknown;
  callerPtyId?: unknown;
  command?: unknown;
  file?: { path?: unknown; line?: unknown; column?: unknown };
  tab?: { ptyId?: unknown; title?: unknown; command?: unknown };
  text?: unknown;
  hostLabel?: unknown;
  /** `open-device` / `confirm-device`. */
  deviceId?: unknown;
  device?: unknown;
  action?: unknown;
  detail?: unknown;
  everyTime?: unknown;
  /** `cancel`: the request whose question main withdrew. */
  of?: unknown;
  branch?: unknown;
  prompt?: unknown;
  projectId?: unknown;
  launch?: {
    sessionId?: unknown;
    branch?: unknown;
    prompt?: unknown;
    template?: { command?: unknown; agentLabel?: unknown };
  };
  targetId?: unknown;
  targetLabel?: unknown;
  targetHostId?: unknown;
  child?: unknown;
  ci?: { pipeline?: unknown; ref?: unknown; sha?: unknown; jobs?: unknown };
};

const sessions = new Set<D0Session>();
let unsubscribe: (() => void) | null = null;

/** Whether `s` has a tab (or an eager / dock shell) on terminal `ptyId`. */
export function sessionOwnsPty(s: Pick<D0Session, 'sessionId' | 'tabs'>, ptyId: string): boolean {
  if (sessionOfPty(ptyId) === s.sessionId) return true;
  return Object.values(s.tabs()).some((t) => t.ptyId === ptyId);
}

/** The mounted session with a tab on `ptyId`, if this window shows one. */
export function sessionOfTerminal(ptyId: string): D0Session | null {
  return [...sessions].find((s) => sessionOwnsPty(s, ptyId)) ?? null;
}

/** Whether this window shows session `sessionId`. */
export function showsSession(sessionId: string): boolean {
  return [...sessions].some((s) => s.sessionId === sessionId);
}

/** Who runs in terminal `ptyId` (`Claude Code`, "An agent"), as this window names it. */
export function agentNameOf(ptyId: string): string {
  const s = sessionOfTerminal(ptyId);
  return s ? agentNameFor(s.tabs(), ptyId) : 'An agent';
}

const isCommand = (c: unknown): c is D0Command => {
  const r = c as Partial<D0Command> | null;
  return (
    !!r &&
    typeof r.id === 'string' &&
    typeof r.name === 'string' &&
    typeof r.command === 'string' &&
    typeof r.openPreview === 'boolean'
  );
};

function install(): void {
  if (unsubscribe) return;
  const api = window.api?.d0;
  if (!api?.onAgentRequest) return;
  unsubscribe = api.onAgentRequest((req: D0Request) => {
    if (req.op === 'resolve') {
      const s = typeof req.ptyId === 'string' ? sessionOfTerminal(req.ptyId) : null;
      api.agentReply(req.reqId, s ? { sessionId: s.sessionId, projectId: s.projectId } : null);
      return;
    }
    if (req.op === 'run-command') {
      const s = [...sessions].find((x) => x.sessionId === req.sessionId);
      if (!s || !isCommand(req.command)) {
        api.agentReply(req.reqId, null);
        return;
      }
      void s
        .runCommand(req.command)
        .catch((err: unknown): DockRun => ({ error: String(err), code: 1 }))
        .then((r) => api.agentReply(req.reqId, r));
      return;
    }
    const reply = (result: unknown): void => api.agentReply(req.reqId, result);
    if (req.op === 'open-file' || req.op === 'open-tab') {
      const ws = workspaceOf(req.sessionId);
      if (!ws) {
        reply(null);
        return;
      }
      reply(req.op === 'open-file' ? openFile(ws, req) : openTab(ws, req));
      return;
    }
    if (req.op === 'open-device') {
      const ws = workspaceOf(req.sessionId);
      reply(ws ? openDevice(ws, req) : null);
      return;
    }
    if (req.op === 'confirm-device') {
      if (typeof req.sessionId !== 'string' || !showsSession(req.sessionId)) {
        reply(null);
        return;
      }
      void confirmDevice(req).then(reply, () => reply(null));
      return;
    }
    if (req.op === 'confirm-tab-command') {
      if (typeof req.sessionId !== 'string' || !showsSession(req.sessionId)) {
        reply(null);
        return;
      }
      void confirmTabCommand(req).then(reply, () => reply('no'));
      return;
    }
    if (req.op === 'confirm-session-new' || req.op === 'confirm-session-send') {
      if (typeof req.sessionId !== 'string' || !showsSession(req.sessionId)) {
        reply(null);
        return;
      }
      const question =
        req.op === 'confirm-session-new' ? confirmSessionNew(req) : confirmSessionSend(req);
      // A window that failed to ask answers nothing: main tries the next.
      void question.then(reply, () => reply(null));
      return;
    }
    if (req.op === 'launch-session') {
      void launchForAgent(req).then(reply, (err: unknown) =>
        reply({ error: err instanceof Error ? err.message : String(err), code: 1 }),
      );
      return;
    }
    if (req.op === 'send-to-session') {
      void sendForAgent(req).then(reply, (err: unknown) =>
        reply({ error: err instanceof Error ? err.message : String(err), code: 1 }),
      );
      return;
    }
    if (req.op === 'rule-notify') {
      // One of the user's rules: double0's words, not an agent's.
      if (typeof req.sessionId !== 'string' || typeof req.text !== 'string') {
        reply(null);
        return;
      }
      reply(signalRuleNotice(req.sessionId, req.text));
      return;
    }
    if (req.op === 'send-ci-log') {
      void sendCiLogForRule(req).then(reply, (err: unknown) =>
        reply({ error: err instanceof Error ? err.message : String(err), code: 1 }),
      );
      return;
    }
    if (req.op === 'cancel') {
      // Main stopped waiting for an answer (its deadline): the question goes.
      if (typeof req.of === 'string') openQuestions.get(req.of)?.abort();
      reply(null);
      return;
    }
    if (req.op === 'notify') {
      if (typeof req.sessionId !== 'string' || typeof req.text !== 'string') {
        reply(null);
        return;
      }
      reply(
        signalAgentNotice(req.sessionId, req.text, {
          agent: typeof req.callerPtyId === 'string' ? agentNameOf(req.callerPtyId) : 'An agent',
          ...(typeof req.hostLabel === 'string' ? { hostLabel: req.hostLabel } : {}),
        }),
      );
      return;
    }
    reply(null);
  });
}

type Workspace = Pick<WorkspaceLayoutContextValue, 'layout' | 'dispatch'>;

/** The workspace of a mounted session, if this window shows it. */
function workspaceOf(sessionId: unknown): Workspace | null {
  if (typeof sessionId !== 'string') return null;
  for (const s of sessions) {
    if (s.sessionId !== sessionId) continue;
    const ws = s.workspace?.();
    if (ws) return ws;
  }
  return null;
}

const mint = (): string => crypto.randomUUID();

function openFile(ws: Workspace, req: D0Request): D0WindowResult {
  const file = req.file;
  if (!file || typeof file.path !== 'string' || !file.path)
    return { error: 'bad request', code: 1 };
  // The caret goes to the line without the keyboard following it - and not
  // at all in an editor the user may be typing in (the active pane's front
  // tab): a caret moved under someone's hands sends their next keys to the
  // agent's line.
  const wantsLine = typeof file.line === 'number' && file.line > 0;
  const usersEditor = isUserEditor(ws.layout, file.path);
  if (wantsLine && !usersEditor)
    requestEditorReveal(file.path, {
      line: file.line as number,
      ...(typeof file.column === 'number' ? { column: file.column } : {}),
      focus: false,
    });
  for (const action of openFileActions(ws.layout, file.path, String(req.callerPtyId ?? ''), mint))
    ws.dispatch(action);
  return wantsLine && usersEditor
    ? { ok: true, note: 'the user is editing that file - its caret was left where it is' }
    : { ok: true };
}

function openTab(ws: Workspace, req: D0Request): D0WindowResult {
  const tab = req.tab;
  // Main mints the id (its output ring is keyed by it): a new one only.
  if (!tab || typeof tab.ptyId !== 'string' || !UUID.test(tab.ptyId))
    return { error: 'bad request', code: 1 };
  if (Object.values(ws.layout.tabs).some((t) => t.ptyId === tab.ptyId))
    return { error: 'that tab exists already', code: 1 };
  const command = typeof tab.command === 'string' ? tab.command : '';
  // Typed by main at the shell's first prompt, once - never a timed write,
  // and never again when the tab comes back after a restart.
  if (command.trim()) setOneShotCommand(tab.ptyId, command);
  const title = typeof tab.title === 'string' ? tab.title : 'Terminal';
  for (const action of openTabActions(
    ws.layout,
    { ptyId: tab.ptyId, title },
    String(req.callerPtyId ?? ''),
    mint,
  ))
    ws.dispatch(action);
  return { ok: true };
}

/**
 * `d0 device attach`: the session's tab for the device - one already showing
 * it stays as it is, else a new device tab behind the agent's terminal.
 */
function openDevice(ws: Workspace, req: D0Request): D0WindowResult {
  const deviceId = typeof req.deviceId === 'string' ? req.deviceId : '';
  if (!/^(ios|android):[A-Za-z0-9._:-]{1,120}$/.test(deviceId))
    return { error: 'bad request', code: 1 };
  const tabs = Object.values(ws.layout.tabs).filter((t) => t.kind === DEVICE_TAB_KIND);
  if (tabs.some((t) => deviceOfTab(t.id) === deviceId)) return { ok: true };
  const id = mint();
  setDeviceOfTab(id, deviceId);
  for (const action of openKindTabActions(
    ws.layout,
    { id, kind: DEVICE_TAB_KIND, title: 'Device' },
    String(req.callerPtyId ?? ''),
  ))
    ws.dispatch(action);
  return { ok: true };
}

/**
 * May the agent act on a device? Once per session and device ("For this
 * session"), or just this once; a link asks every time and shows it as
 * written. A phone is called a phone.
 */
function confirmDevice(req: D0Request): Promise<'once' | 'session' | 'no'> {
  const ctl = new AbortController();
  openQuestions.set(req.reqId, ctl);
  const named = typeof req.callerPtyId === 'string' ? agentNameOf(req.callerPtyId) : 'An agent';
  // Mid-sentence: "Let an agent use…", never "Let An agent".
  const agent = named === 'An agent' ? 'an agent' : named;
  const sessionId = String(req.sessionId);
  const label = agentSessionsCollection.get(sessionId)?.label ?? 'this session';
  const d = (req.device ?? {}) as { name?: unknown; physical?: unknown };
  const name = typeof d.name === 'string' ? d.name : 'a device';
  const what = d.physical === true ? `your phone ${name}` : name;
  const everyTime = req.everyTime === true;
  const detail = typeof req.detail === 'string' ? req.detail : '';
  const action = typeof req.action === 'string' ? req.action : 'use';
  return oneQuestionAtATime(ctl.signal, () =>
    choiceDialog<'once' | 'session'>({
      title: everyTime
        ? `Let ${agent} open this link on ${what}?`
        : `Let ${agent} ${action} ${what}?`,
      description: everyTime
        ? `In ${label}, it asks to open:`
        : `In ${label}, it asks to ${action === 'start' ? 'start' : 'tap, type, install and launch apps on'} ${what}.`,
      ...(everyTime && detail ? { literal: detail } : {}),
      choices: everyTime
        ? [{ value: 'once', label: 'Open it' }]
        : [
            { value: 'session', label: 'For this session' },
            { value: 'once', label: 'Once' },
          ],
      cancelLabel: 'No',
      focusCancel: true,
      signal: ctl.signal,
    }),
  )
    .then((answer) => answer ?? 'no')
    .finally(() => openQuestions.delete(req.reqId));
}

/** Whether `filePath` is open in the active pane's front tab - where the user's keys go. */
function isUserEditor(layout: Workspace['layout'], filePath: string): boolean {
  const pane = layout.nodes[layout.activePaneId];
  if (pane?.type !== 'pane') return false;
  const front = layout.tabs[pane.activeTabId];
  return front?.kind === 'editor' && front.filePath === filePath && !front.hostId;
}

/** The questions on screen, by the request that asked (main may withdraw one). */
const openQuestions = new Map<string, AbortController>();
/** The question on screen per session: a second ask joins it, never stacks a dialog. */
const sessionQuestions = new Map<string, Promise<'once' | 'session' | 'no'>>();

/** "Let Claude Code open tabs that run commands?" - the user's say, once per session at most. */
function confirmTabCommand(req: D0Request): Promise<'once' | 'session' | 'no'> {
  const sessionId = String(req.sessionId);
  // A second ask while one is on screen: "for this session" covers it; a
  // "once" was the first one's alone.
  const open = sessionQuestions.get(sessionId);
  if (open) return open.then((a) => (a === 'session' ? 'session' : 'no'));
  const ctl = new AbortController();
  openQuestions.set(req.reqId, ctl);
  const agent = typeof req.callerPtyId === 'string' ? agentNameOf(req.callerPtyId) : 'An agent';
  const label = agentSessionsCollection.get(sessionId)?.label ?? 'this session';
  const where = typeof req.hostLabel === 'string' ? ` on ${req.hostLabel}` : '';
  const command = typeof req.command === 'string' ? req.command : '';
  const asked = oneQuestionAtATime(ctl.signal, () =>
    choiceDialog<'once' | 'session'>({
      title: `Let ${agent} open tabs that run commands?`,
      description: `In ${label}${where}, it asks to run this in a new tab:`,
      // The command in full, as written: what runs is what the user reads.
      literal: command,
      choices: [
        { value: 'session', label: 'For this session' },
        { value: 'once', label: 'Once' },
      ],
      cancelLabel: 'No',
      // The dialog opens while the user may be typing: a stray Enter declines.
      focusCancel: true,
      signal: ctl.signal,
    }),
  )
    .then((answer) => answer ?? 'no')
    .finally(() => {
      openQuestions.delete(req.reqId);
      sessionQuestions.delete(sessionId);
    });
  sessionQuestions.set(sessionId, asked);
  return asked;
}

/**
 * Every `d0` question of this window waits for the one before it to close:
 * dialogs never stack (a second over the first would take the keyboard
 * from it). One withdrawn while it waited never shows.
 */
let questionTail: Promise<unknown> = Promise.resolve();
function oneQuestionAtATime<T>(
  signal: AbortSignal,
  show: () => Promise<T | null>,
): Promise<T | null> {
  const run = questionTail.then(() => (signal.aborted ? null : show()));
  questionTail = run.catch(() => undefined);
  return run;
}

/** A question main may withdraw (its deadline), kept by the request that asked. */
function withdrawable<T>(
  reqId: string,
  show: (signal: AbortSignal) => Promise<T | null>,
): Promise<T | null> {
  const ctl = new AbortController();
  openQuestions.set(reqId, ctl);
  return oneQuestionAtATime(ctl.signal, () => show(ctl.signal)).finally(() =>
    openQuestions.delete(reqId),
  );
}

/**
 * A session's name as a question shows it, with its short id beside it: a
 * label can come from a terminal title an agent printed, so one carrying a
 * control or invisible character reads as the id alone.
 */
export function shownSessionName(label: unknown, id: string): string {
  const id8 = id.slice(0, 8);
  if (typeof label !== 'string' || !label.trim() || hasHidden(label)) return id8;
  const name = label.length > 64 ? `${label.slice(0, 63)}…` : label;
  return `${name} (${id8})`;
}

/** Who asks, in which session, on which host - the question's opening words. */
function askerOf(req: D0Request): { agent: string; label: string; where: string } {
  const named = typeof req.callerPtyId === 'string' ? agentNameOf(req.callerPtyId) : 'An agent';
  // A tab's title is the terminal's, which the program in it may set.
  const agent = hasHidden(named) || named.length > 64 ? 'An agent' : named;
  const label =
    typeof req.sessionId === 'string'
      ? shownSessionName(agentSessionsCollection.get(req.sessionId)?.label, req.sessionId)
      : 'this session';
  const where = typeof req.hostLabel === 'string' ? ` on ${req.hostLabel}` : '';
  return { agent, label, where };
}

/** "N lines" for a question showing text that runs to several. */
const linesOf = (text: string): string => {
  const n = text.split('\n').length;
  return n > 1 ? ` (${n} lines)` : '';
};

/**
 * The agent a session started with `d0 session new` runs: the asking
 * session's own start command (a terminal session with one), else the
 * Tasks agent (Settings › Tasks) - as an unattended task card would start.
 */
export function sessionTemplateFor(
  row: { startCommand?: string | null; runtime?: string | null; agent?: string } | undefined,
  tasksAgent: { command: string; name: string },
): { command: string; agentLabel: string } {
  const own = row && row.runtime == null ? (row.startCommand ?? '').trim() : '';
  if (own) return { command: own, agentLabel: (row?.agent || 'Terminal').slice(0, 32) };
  return { command: tasksAgent.command, agentLabel: tasksAgent.name.slice(0, 32) };
}

type NewAnswer =
  { answer: 'yes'; template: { command: string; agentLabel: string } } | { answer: 'no' };

/** "Let Claude Code start a session?" - asked every time (tier 4), the prompt as written. */
async function confirmSessionNew(req: D0Request): Promise<NewAnswer> {
  const { agent, label, where } = askerOf(req);
  const branch = sanitizeWorktreeName(typeof req.branch === 'string' ? req.branch : '');
  const prompt = typeof req.prompt === 'string' ? req.prompt : '';
  if (!branch || !prompt) return { answer: 'no' };
  // Loaded on use: the bridge loads in every window, the Tasks store and the
  // launch chain only when an agent asks.
  const { getDefaultTaskAgent } = await import('../tasks/settings');
  const template = sessionTemplateFor(
    typeof req.sessionId === 'string' ? agentSessionsCollection.get(req.sessionId) : undefined,
    getDefaultTaskAgent(),
  );
  return withdrawable(req.reqId, (signal) =>
    choiceDialog<'yes'>({
      title: `Let ${agent} start a session?`,
      description: `From ${label}${where}: a new session on worktree and branch ${branch}, running ${template.command}, with this prompt${linesOf(prompt)}:`,
      literal: prompt,
      choices: [{ value: 'yes', label: 'Start session' }],
      cancelLabel: 'No',
      // The dialog opens while the user may be typing: a stray Enter declines.
      focusCancel: true,
      signal,
    }),
  ).then((a) => (a === 'yes' ? { answer: 'yes', template } : { answer: 'no' }));
}

/** "Let Claude Code prompt Fix login?" - asked every time (tier 4), the text as written. */
async function confirmSessionSend(req: D0Request): Promise<'yes' | 'no'> {
  const { agent, label, where } = askerOf(req);
  const targetId = typeof req.targetId === 'string' ? req.targetId : '';
  const text = typeof req.text === 'string' ? req.text : '';
  if (!text || !targetId) return 'no';
  const name = shownSessionName(
    agentSessionsCollection.get(targetId)?.label ?? req.targetLabel,
    targetId,
  );
  // A target on another machine than the asking agent's (a linked host
  // project's session) says so: the prompt runs there.
  let on = '';
  if (typeof req.targetHostId === 'string' && req.targetHostId) {
    const { getHost } = await import('../hosts/hosts-store');
    const host = getHost(req.targetHostId)?.label;
    on = ` on ${host && !hasHidden(host) ? host : 'another machine'}`;
  }
  return withdrawable(req.reqId, (signal) =>
    choiceDialog<'yes'>({
      title:
        req.child === true
          ? `Let ${agent} prompt ${name}?`
          : `Let ${agent} prompt ${name}, a session it did not start?`,
      description: `From ${label}${where}, it asks to type this into ${name}${on} as its next prompt${linesOf(text)}:`,
      literal: text,
      choices: [{ value: 'yes', label: 'Send' }],
      cancelLabel: 'No',
      focusCancel: true,
      signal,
    }),
  ).then((a) => (a === 'yes' ? 'yes' : 'no'));
}

/** What the window answers to `launch-session` (main's `LaunchResult`). */
type LaunchAnswer = { ok: true; branch?: string } | { error: string; code?: 1 | 2 | 3 };

/**
 * Launch the session the user just allowed - through `launchSession`, as a
 * task card does, under the id main chose; never opened, never focused: the
 * user's window stays where it is. A failure goes back to the agent, not
 * into a dialog.
 */
async function launchForAgent(req: D0Request): Promise<LaunchAnswer | null> {
  const plan = req.launch;
  const projectId = typeof req.projectId === 'string' ? req.projectId : '';
  const project = projectId ? projectsCollection.get(projectId) : undefined;
  if (!project) return null;
  const id = typeof plan?.sessionId === 'string' && UUID.test(plan.sessionId) ? plan.sessionId : '';
  const branch = typeof plan?.branch === 'string' ? plan.branch : '';
  const prompt = typeof plan?.prompt === 'string' ? plan.prompt : '';
  const command = typeof plan?.template?.command === 'string' ? plan.template.command : '';
  const agentLabel =
    typeof plan?.template?.agentLabel === 'string' ? plan.template.agentLabel : 'Terminal';
  if (!id || !branch || !prompt || !command) return { error: 'bad request', code: 1 };
  if (agentSessionsCollection.get(id)) return { error: 'that session exists already', code: 1 };
  const [{ launchSession }, { plainCommand, taskLaunchLine }] = await Promise.all([
    import('@renderer/lib/session/launch-session'),
    import('../tasks/settings'),
  ]);
  // A caller rooted in a sub-folder of the project (a folder of checkouts)
  // branches from the repo that holds it - but never from inside its own
  // worktree, which would nest a worktree in a worktree.
  const caller =
    typeof req.sessionId === 'string' ? agentSessionsCollection.get(req.sessionId) : undefined;
  const rootPath = caller && !caller.worktreePath ? (caller.rootPath ?? null) : null;
  let failure: string | null = null;
  const launched = await launchSession({
    rootPath,
    id,
    name: branch,
    // What it stores ("+" tabs, a respawn): the agent with no prompt; the
    // prompt rides the first spawn only, quoted as one word.
    startCommand: plainCommand(command),
    firstRunCommand: taskLaunchLine(command, prompt),
    agentLabel,
    runOnNewTerminal: true,
    projectId,
    projectPath: project.path,
    ownerId: LOCAL_OWNER,
    worktree: true,
    reportError: ({ title, description }) => {
      failure = `${title}: ${description}`;
    },
  });
  if (!launched) return { error: failure ?? 'the session was not created', code: 1 };
  const worktree = agentSessionsCollection.get(launched)?.worktreePath ?? '';
  const got = worktree.split(/[\\/]/).pop();
  return got ? { ok: true, branch: got } : { ok: true };
}

/**
 * Type an agent's text into another session's agent - the ship flow's path
 * (`sendTextToAgent`, its in-flight flag shared with reviews and CI logs, so
 * two prompts never interleave) - unless the user typed into that agent's
 * terminal in the last seconds: the text would land in their draft.
 */
async function sendForAgent(req: D0Request): Promise<D0WindowResult | null> {
  const sessionId = typeof req.sessionId === 'string' ? req.sessionId : '';
  const text = typeof req.text === 'string' ? req.text : '';
  const row = sessionId ? agentSessionsCollection.get(sessionId) : undefined;
  if (!row || !text) return null;
  // A session never opened in this run has no layout yet: the one it will
  // open with (its conversation tab) names its agent.
  const layout =
    getKnownSessionLayout(sessionId) ??
    initialLayout(
      sessionId,
      row.agent || 'Terminal',
      row.startCommand ?? undefined,
      row.runtime ? { view: row.runtime } : {},
    );
  const { reviewTarget, sendTextToAgent } = await import('../changes/review-store');
  const target = reviewTarget(sessionId, layout);
  if (!target) return { error: 'that session runs no agent to prompt', code: 1 };
  if (target.key.startsWith('cli:') && resizeKindNow(target.key.slice(4)) === 'claim')
    return { error: 'the user is typing in that session - try again in a moment', code: 2 };
  const sent = await sendTextToAgent(sessionId, layout, text);
  return 'ok' in sent ? { ok: true } : { error: sent.error, code: 1 };
}

/** A rule's CI payload, read defensively. */
function ciOf(req: D0Request): {
  pipeline: string;
  ref: string;
  sha: string;
  jobs: { job: string; log: string; truncated: boolean }[];
} | null {
  const ci = req.ci;
  if (!ci || typeof ci.pipeline !== 'string' || typeof ci.ref !== 'string') return null;
  if (typeof ci.sha !== 'string' || !Array.isArray(ci.jobs)) return null;
  const jobs = ci.jobs.flatMap((j: unknown) => {
    const r = j as { job?: unknown; log?: unknown; truncated?: unknown } | null;
    return r && typeof r.job === 'string' && typeof r.log === 'string'
      ? [{ job: r.job, log: r.log, truncated: r.truncated === true }]
      : [];
  });
  return jobs.length ? { pipeline: ci.pipeline, ref: ci.ref, sha: ci.sha, jobs } : null;
}

/**
 * One of the user's rules sends a failed CI run's logs to the session's
 * agent - the ship flow's "Fix with agent" prompt and path
 * (`formatFailedJobsPrompt`, `sendTextToAgent`), with the same guard as an
 * agent's `d0 session send`: never into a terminal the user is typing in.
 */
async function sendCiLogForRule(req: D0Request): Promise<D0WindowResult | null> {
  const ci = ciOf(req);
  if (!ci || typeof req.sessionId !== 'string') return { error: 'bad request', code: 1 };
  const { formatFailedJobsPrompt } = await import('../changes/review-prompt');
  return sendForAgent({ ...req, text: formatFailedJobsPrompt(ci) });
}

/** A mounted session's dock: answer main's asks for it. */
export function registerD0Session(s: D0Session): () => void {
  sessions.add(s);
  install();
  return () => {
    sessions.delete(s);
  };
}

/** Tests: forget every session and the listener. */
export function resetD0BridgeForTest(): void {
  sessions.clear();
  for (const ctl of openQuestions.values()) ctl.abort();
  openQuestions.clear();
  sessionQuestions.clear();
  questionTail = Promise.resolve();
  unsubscribe?.();
  unsubscribe = null;
}
