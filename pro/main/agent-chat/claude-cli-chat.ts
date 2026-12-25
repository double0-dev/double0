/**
 * The Claude chat view over the REAL `claude` CLI:
 * a terminal tab runs Claude Code as always,
 * and a chat view follows it - no Agent SDK, no second login, the user's own
 * CLI under its own terms. The same view follows a tab's `codex`:
 * which CLI runs is read off the tab's usage
 * capture every poll (`followAgent`), and Codex gets its own record
 * (`<userData>/codex-sessions`), translator (`codex-rollout.ts`), mode
 * reader and commands (`codex-cli.ts`). What differs for Codex is noted where
 * it differs; the list below is Claude's.
 *
 * Per followed tab (keyed by its pty id; only tabs with a restart-stable uuid
 * have the record files this reads - agent-resume.ts):
 *
 * - **Conversation**: the SessionStart hook records the transcript's path in
 *   `<record>.transcript` (claude-status-hooks.ts). This tails that file and
 *   streams it through `ClaudeTranscriptTranslator` - the same AG-UI chunks an
 *   ACP chat streams. A `/clear` or in-Claude `/resume` records a new path:
 *   the view starts over on the new conversation (`reset`).
 * - **Prompts**: typed into the pty as a bracketed paste, then Enter - exactly
 *   what the user would do in the terminal. Refused while Claude is not up
 *   (the shell would get the text) or waits on a dialog (the text would answer
 *   it).
 * - **Stop**: Esc, Claude's own interrupt key.
 * - **Approvals**: while this follows the tab, the `<record>.ask` folder
 *   exists and the PermissionRequest hook files each request there and waits
 *   for an answer (`<pid>.req` → `<pid>.ans`). The TUI dialog shows meanwhile;
 *   whichever answers first wins. A request whose hook is gone (answered in
 *   the TUI, timed out) is withdrawn from the view.
 * - **Liveness**: Claude is up when the tab's foreground is a program and the
 *   tab speaks the status markers (they retire on SessionEnd) - `double0.session`
 *   / `double0.exit` tell the view.
 *
 * Pure node (no Electron): the terminal backend is injected.
 */
import {
  access,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { StreamChunk } from '@tanstack/ai';
import { parseCapture, resolveAgentDir } from '../usage/agent-usage-model';
import { PERMISSION_WAIT_SECONDS } from '../../../src/main/claude-status-hooks';
import {
  claudeSessionIdForPty,
  claudeSessionRecordPath,
  recordedClaudeSessionId,
} from '../../../src/main/agent-resume';
import type { AgentStatus } from '../../../src/main/terminal-modes';
import type { ChatImage } from './acp-translate';
import { claudeCommands } from './claude-commands';
import {
  BASE_CLI_MODES,
  CLI_MODE_NAMES,
  parseCliMode,
  dialogKeyInput,
  parseScreenDialog,
  planDialogKey,
  promptBox,
  type CliMode,
  type PlanChoice,
  type ScreenDialog,
} from '../../../src/main/agent-screen/claude-screen';
import {
  ClaudeTranscriptTranslator,
  claudeToolCall,
  subagentStepTitles,
} from './claude-transcript';
import { chatEpochChunk, chatEpochOf, type ChatChunkAt } from './chat-state';
import { CODEX_COMMANDS, CODEX_MODE_NAMES, parseCodexMode, type CodexMode } from './codex-cli';
import { CodexRolloutTranslator } from './codex-rollout';
import type { CliChatResult, CliChatsApi, CliEditQueueResult } from '../../daemon/chat-host-api';
import type { AgentTerminal } from '../../../src/main/agent-screen/agent-terminal';

export type { AgentTerminal } from '../../../src/main/agent-screen/agent-terminal';

/** The chat-store key of a tab's CLI chat (the ACP chats use the session id). */
export function cliViewKey(ptyId: string): string {
  return `cli:${ptyId}`;
}

export type CliChatOptions = {
  /** `<userData>/claude-sessions` (agent-resume.ts). */
  recordsDir: string;
  /**
   * `<userData>/codex-sessions` (agent-resume.ts): set, a tab whose `codex`
   * runs (its usage capture names a live Codex pid) is followed as Codex.
   */
  codexRecordsDir?: string;
  terminal: AgentTerminal;
  /**
   * Live chunks (`at`: their conversation and offset in it - views apply
   * each exactly once) or a reset (views reload from `open`).
   */
  emit: (ptyId: string, chunks: StreamChunk[], reset: boolean, at?: ChatChunkAt) => void;
  /** Where to look for a transcript the hook has not recorded (a Claude launched before this build). */
  configDirs?: () => string[];
  pollMs?: number;
  genId?: () => string;
  now?: () => number;
  /**
   * The tab's status line capture (agent-usage.ts): the model and context
   * use Claude reports there show in the chat header.
   */
  usageFile?: (ptyId: string) => string | null;
  /** How long a tab no window shows is still followed (a quick remount keeps it). */
  releaseGraceMs?: number;
  /** Test seam: whether a process (a waiting hook, Claude itself) still runs. */
  pidAlive?: (pid: number) => boolean;
};

// Core vocabulary.
export type { CliChatResult };

const DEFAULT_POLL_MS = 400;
/** A request not matched to its tool call within this long shows on its own. */
const MATCH_GRACE_MS = 1200;
/**
 * Quiet this long with the markers saying idle → a turn the transcript left
 * open is over. Long on purpose: the transcript's own `turn_duration` is the
 * real end, and Claude can go idle mid-turn (a Stop hook fires on an empty
 * reply, then Claude is re-prompted and answers - seen live on 2.1.289).
 */
const IDLE_CLOSE_MS = 15_000;
/** The longest prompt typed into the pty in one go. */
export const MAX_CLI_PROMPT = 100_000;
/** Between the pastes of one prompt: each lands in the TUI before the next. */
const PASTE_GAP_MS = 120;
const IMAGE_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};
/** A tab no window shows any more is still followed this long. */
const RELEASE_GRACE_MS = 30_000;
/** How often the status line capture is re-read. */
const USAGE_EVERY_MS = 2000;
/** The plan card's options - answered in Claude's own dialog, by key (claude-screen.ts). */
const PLAN_ACCEPT_EDITS = 'plan-accept-edits';
const PLAN_ASK = 'plan-ask';
const PLAN_KEEP = 'plan-keep';
/** Shift+Tab presses a mode switch tries before it gives up. */
const MODE_PRESSES = 6;
const MODE_REPAINT_MS = 100;
/** Polls (of MODE_REPAINT_MS) for the footer to show the next mode after a press. */
const MODE_REPAINT_TRIES = 15;
/**
 * A dialog no hook reports (claude-screen.ts › parseScreenDialog) shows in the
 * chat once on screen this long with no hook request open: a permission
 * dialog draws a moment before its hook's request is read.
 */
const SCREEN_DIALOG_SETTLE_MS = 900;
/** The longest answer to one of Claude's questions. */
const MAX_ANSWER = 4000;
/** A Codex permission card's third option: withdraw the request, Codex asks in its own dialog. */
const ANSWER_IN_TERMINAL = 'terminal';
/** Transcript bytes read per poll: a long conversation loads in slices, not one buffer. */
const READ_SLICE = 4 * 1024 * 1024;
/** How long a dialog key waits for the TUI's repaint before it answers. */
const DIALOG_KEY_REPAINT_MS = 300;
/** How long a slash command typed from the chat is watched for the picker it opens. */
const PICKER_REVEAL_MS = 1500;
/** The step a repaint is watched in. */
const REPAINT_STEP_MS = 16;
/** How often running subagents' transcripts are read. */
const SUBAGENT_EVERY_MS = 1000;
/** How often an unrecorded transcript is searched for across the config dirs. */
const SEARCH_EVERY_MS = 10_000;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Every Claude config dir worth a look: the env's, `~/.claude`, and `~/.claude-*` siblings. */
async function defaultConfigDirs(): Promise<string[]> {
  const home = homedir();
  const dirs = new Set<string>();
  if (process.env.CLAUDE_CONFIG_DIR?.trim()) dirs.add(process.env.CLAUDE_CONFIG_DIR.trim());
  try {
    for (const name of await readdir(home)) {
      if (name === '.claude' || name.startsWith('.claude-')) dirs.add(join(home, name));
    }
  } catch {
    dirs.add(join(home, '.claude'));
  }
  return [...dirs];
}

/** The `<id>.jsonl` under any config dir's projects folders. */
async function findTranscript(dirs: string[], sessionId: string): Promise<string | null> {
  for (const dir of dirs) {
    const projects = join(dir, 'projects');
    let folders: string[];
    try {
      folders = await readdir(projects);
    } catch {
      continue;
    }
    for (const folder of folders) {
      const path = join(projects, folder, `${sessionId}.jsonl`);
      try {
        await access(path);
        return path;
      } catch {
        // Not in this folder.
      }
    }
  }
  return null;
}

type Pending = {
  pid: number;
  /** A tool's permission, Claude's question to the user, or its plan to approve. */
  kind: 'tool' | 'question' | 'plan';
  toolCallId: string | null;
  name: string;
  input: Record<string, unknown>;
  /** The rules "Always allow" adds (the request's `addRules` suggestions only). */
  rules: unknown[];
  firstSeen: number;
  shown: boolean;
};

/** Which CLI a followed tab runs. */
type CliAgent = 'claude' | 'codex';

const AGENT_INFO: Record<CliAgent, { name: string; short: string }> = {
  claude: { name: 'Claude Code', short: 'Claude' },
  codex: { name: 'Codex', short: 'Codex' },
};

class CliChatWatcher {
  private translator!: ClaudeTranscriptTranslator | CodexRolloutTranslator;
  /**
   * The CLI the tab runs (detected every poll, `followAgent`): Codex while its
   * usage capture names a live Codex pid, else Claude. A switch starts the
   * chat over, as a new conversation does.
   */
  private agent: CliAgent = 'claude';
  private agentKnown = false;
  /** The running Codex's pid, from its usage capture (the `codex` shim's own). */
  private codexPid: number | null = null;
  /**
   * Everything emitted since the last reset - what `open` hands a window. Its
   * first chunk names the conversation's epoch (chat-state.ts › chatEpochOf).
   */
  chunks: StreamChunk[] = [];
  private epoch = '';
  private transcript: string | null = null;
  private offset = 0;
  /** The bytes of a line Claude is still writing (decoded once whole: a split character survives). */
  private partial: Buffer = Buffer.alloc(0);
  private searchedAt = 0;
  private alive: boolean | null = null;
  private lastData = 0;
  private readonly pending = new Map<number, Pending>();
  /** Answered here, until the hook takes its request away - never shown again. */
  private readonly answered = new Set<number>();
  /** The dialog the markers' needs-input is about was answered here (until they move on). */
  private answeredDialog = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking: Promise<void> | null = null;
  private disposed = false;

  constructor(
    private readonly ptyId: string,
    private readonly claudeRecord: string,
    private readonly codexRecord: string | null,
    private readonly opts: CliChatOptions,
  ) {
    this.fresh();
  }

  /** The record of the CLI the tab runs: its transcript, pid, permission folder and images. */
  private get recordPath(): string {
    return this.agent === 'codex' && this.codexRecord ? this.codexRecord : this.claudeRecord;
  }

  get askDir(): string {
    return `${this.recordPath}.ask`;
  }

  private get label(): string {
    return AGENT_INFO[this.agent].short;
  }

  async start(): Promise<void> {
    this.opts.terminal.follow?.(this.ptyId);
    await this.followAgent();
    await this.tick();
    this.timer = setInterval(() => void this.tick(), this.opts.pollMs ?? DEFAULT_POLL_MS);
  }

  /** Whether the transcript has bytes not read yet (a long one loads in slices). */
  behind = false;

  /** One poll; overlapping calls share the one in flight. */
  tick(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.ticking ??= this.poll().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  /** `keepAsk`: another watcher (the daemon's) follows the tab on and uses the folder. */
  async dispose({ keepAsk = false }: { keepAsk?: boolean } = {}): Promise<void> {
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    await this.ticking?.catch(() => undefined);
    if (keepAsk) return;
    // Waiting hooks see their request go and give up (the TUI dialog stays).
    for (const record of [this.claudeRecord, this.codexRecord]) {
      if (record)
        await rm(`${record}.ask`, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async prompt(text: string, images: ChatImage[] = []): Promise<CliChatResult> {
    const body = text.replace(/\r\n?/g, '\n').trim();
    if (!body && images.length === 0) return { error: 'Nothing to send.' };
    if (body.length > MAX_CLI_PROMPT)
      return { error: 'The prompt is too long to type into the terminal.' };
    const { alive, status } = await this.probe();
    if (!alive) {
      return { error: `${this.label} is not running in this terminal. Start it there first.` };
    }
    // The markers say needs-input until the next tool finishes - also right
    // after the dialog was answered from here; only a dialog no one has
    // answered blocks typing (the text would answer it).
    if (
      (status === 'needs-input' && !this.answeredDialog) ||
      this.pending.size > 0 ||
      (await this.requestFiled())
    ) {
      return {
        error: `${this.label} is waiting for an answer. Answer it first (here or in the terminal).`,
      };
    }
    // Claude's own dialogs no hook reports (new MCP servers, the folder's
    // trust): the pasted text and Enter would answer them - Enter on the
    // MCP list enables every server ticked by default.
    if (this.agent === 'claude') {
      await this.opts.terminal.screenSettled(this.ptyId);
      const lines = this.opts.terminal.screen(this.ptyId);
      // Any picker: a slash command's (`/resume` types into its search).
      if (lines && parseScreenDialog(lines, { any: true })) {
        return {
          error: `${this.label} is showing a dialog. Answer it first (here or in the terminal).`,
        };
      }
    }
    // Codex's own dialogs (before its hooks are trusted there are no markers
    // or requests) hide the composer: Enter would pick the highlighted
    // option, usually "Yes". Type only while the composer shows
    // (review, 2026-10-06).
    if (this.agent === 'codex') {
      await this.opts.terminal.screenSettled(this.ptyId);
      const lines = this.opts.terminal.screen(this.ptyId);
      if (!lines || parseCodexMode(lines) === null) {
        return {
          error: `${this.label} is showing a dialog. Answer it in the terminal first.`,
        };
      }
    }
    // A bracketed paste keeps newlines as text (not Enter) and arrives as one
    // input. No control characters but newline and tab inside it: an ESC
    // could end the paste early (`ESC[201~`) or drive the TUI.
    const safe = body.replace(CONTROL_CHARS, '');
    const paths: string[] = [];
    try {
      for (const image of images) paths.push(await this.saveImage(image));
    } catch {
      return { error: `Could not save the image for ${this.label}.` };
    }
    const pause = () => new Promise((r) => setTimeout(r, PASTE_GAP_MS));
    // An image goes in as its file's path, pasted on its own: Claude's TUI
    // turns a pasted image path into an attachment ("[Image #1]", verified
    // on 2.1.289) - the same as dragging the file in. So does Codex's
    // (`handle_paste_image_path`, 0.160.0 source).
    for (const path of paths) {
      this.opts.terminal.input(this.ptyId, `\u001b[200~${path}\u001b[201~`);
      await pause();
    }
    if (safe) {
      this.opts.terminal.input(
        this.ptyId,
        `\u001b[200~${paths.length > 0 ? ' ' : ''}${safe}\u001b[201~`,
      );
      await pause();
    }
    // Enter on its own, after the TUI took the paste in.
    const shown = this.opts.terminal.screen(this.ptyId)?.join('\n') ?? '';
    this.opts.terminal.input(this.ptyId, '\r');
    // A slash command may open a picker (`/model`): shown the moment it draws.
    if (safe.startsWith('/')) void this.revealPicker(shown);
    return { ok: true };
  }

  /**
   * A request the hook filed that no poll has read yet: a dialog opened right
   * after the last one was answered here - typed text would answer it.
   */
  private async requestFiled(): Promise<boolean> {
    try {
      const names = await readdir(this.askDir);
      for (const n of names) {
        if (!/^\d+\.req$/.test(n) || this.answered.has(Number(n.slice(0, -4)))) continue;
        if (await this.requestLive(Number(n.slice(0, -4)), join(this.askDir, n))) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Whether a request's hook still waits: its pid alive, and the request no
   * older than the hook ever waits - a SIGKILLed hook's pid can be reused by
   * another process, which would keep a dead request blocking typing
   * (review, 2026-10-06).
   */
  private async requestLive(pid: number, path: string): Promise<boolean> {
    if (!(this.opts.pidAlive ?? defaultPidAlive)(pid)) return false;
    try {
      return Date.now() - (await stat(path)).mtimeMs < (PERMISSION_WAIT_SECONDS + 30) * 1000;
    } catch {
      return false;
    }
  }

  /** A pasted image as a file Claude can attach, kept with the tab's records. */
  private async saveImage(image: ChatImage): Promise<string> {
    const ext = IMAGE_EXT[image.mimeType];
    if (!ext) throw new Error('unsupported image type');
    const dir = `${this.recordPath}.images`;
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${randomUUID()}.${ext}`);
    await writeFile(path, Buffer.from(image.data, 'base64'));
    return path;
  }

  async cancel(): Promise<boolean> {
    const { alive } = await this.probe();
    if (!alive) return false;
    this.opts.terminal.input(this.ptyId, '\u001b');
    return true;
  }

  /** Answer a permission / plan request with one of its options (null = deny). */
  async respond(requestId: string, optionId: string | null): Promise<boolean> {
    const p = this.pending.get(Number(requestId));
    if (!p || p.kind === 'question') return false;
    if (this.agent === 'codex' && optionId === ANSWER_IN_TERMINAL) return this.withdraw(p.pid);
    // A plan is approved in Claude's own dialog - the CLI ignores a hook's
    // answer to ExitPlanMode (2.1.289), a key press it takes: the option's
    // number, read off the tab's screen.
    if (p.kind === 'plan') return this.answerPlanDialog(optionId);
    const answer = optionId ?? 'deny';
    let body: string | null = null;
    if (answer === 'allow' || answer === 'deny') body = `${answer}\n`;
    else if (answer === 'always' && p.rules.length > 0) {
      body = `always\n${JSON.stringify(p.rules)}\n`;
    }
    return body !== null && this.writeAnswer(p.pid, body);
  }

  /**
   * Take a Codex request back: its hook gives up with no decision and Codex
   * shows its own dialog - with the options the hook cannot give (don't ask
   * again this session, a command prefix). Typing stays blocked: the dialog
   * is open now.
   */
  private async withdraw(pid: number): Promise<boolean> {
    if (this.answered.has(pid)) return false;
    try {
      await rm(join(this.askDir, `${pid}.req`));
    } catch {
      return false;
    }
    this.answered.add(pid);
    // Codex's dialog opens now: typing would answer it.
    this.answeredDialog = false;
    this.resolve(pid);
    return true;
  }

  private async answerPlanDialog(optionId: string | null): Promise<boolean> {
    const choice = (optionId ?? PLAN_KEEP) as PlanChoice;
    if (choice !== PLAN_ACCEPT_EDITS && choice !== PLAN_ASK && choice !== PLAN_KEEP) return false;
    const p = [...this.pending.values()].find((x) => x.kind === 'plan');
    if (!p || this.answered.has(p.pid)) return false;
    // Answered before the first await: a double click's second call must not
    // press again (a digit would land in the input box, an Esc interrupt the
    // work just approved) (review, 2026-10-06).
    this.answered.add(p.pid);
    await this.opts.terminal.screenSettled(this.ptyId);
    const lines = this.opts.terminal.screen(this.ptyId);
    const key = lines ? planDialogKey(lines, choice) : null;
    if (!key) {
      this.answered.delete(p.pid);
      return false;
    }
    this.opts.terminal.input(this.ptyId, key);
    this.answeredDialog = true;
    this.resolve(p.pid);
    return true;
  }

  /**
   * Switch Claude's permission mode: Shift+Tab until the footer shows it (the
   * cycle depends on the user's settings - checked after every press).
   */
  async setMode(modeId: string): Promise<CliChatResult> {
    // One switch at a time: two would press over each other.
    const run = this.modeSwitch.then(() => this.switchMode(modeId));
    this.modeSwitch = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private modeSwitch: Promise<void> = Promise.resolve();

  private async switchMode(modeId: string): Promise<CliChatResult> {
    if (!Object.hasOwn(this.modeNames, modeId)) return { error: 'Unknown mode.' };
    const { alive, status } = await this.probe();
    if (!alive) return { error: `${this.label} is not running in this terminal.` };
    // Shift+Tab into an open dialog answers it ("allow all edits").
    if (status === 'needs-input' || this.pending.size > 0) {
      return { error: `${this.label} is waiting for an answer. Answer it first.` };
    }
    const t = this.opts.terminal;
    const read = async () => {
      await t.screenSettled(this.ptyId);
      const lines = t.screen(this.ptyId);
      return lines ? this.parseMode(lines) : null;
    };
    let mode = await read();
    for (let press = 0; press < MODE_PRESSES; press++) {
      if (mode === null) return { error: `Can't see ${this.label}'s mode in its terminal.` };
      if (mode === modeId) {
        this.noteMode(mode);
        return { ok: true };
      }
      const before = mode;
      t.input(this.ptyId, '\u001b[Z');
      // Wait for the footer to move off the mode it showed - a fixed wait
      // read the old footer and pressed again, overshooting.
      for (let wait = 0; wait < MODE_REPAINT_TRIES; wait++) {
        await new Promise((r) => setTimeout(r, MODE_REPAINT_MS));
        mode = await read();
        if (mode !== before) break;
      }
    }
    if (mode) this.noteMode(mode);
    return mode === modeId
      ? { ok: true }
      : { error: `${this.label}'s mode cycle has no such mode.` };
  }

  private mode: CliMode | CodexMode | null = null;
  private modesSeen = new Set<string>(BASE_CLI_MODES);

  private get modeNames(): Record<string, string> {
    return this.agent === 'codex' ? CODEX_MODE_NAMES : CLI_MODE_NAMES;
  }

  /** The mode the tab's footer shows, read the running CLI's way. */
  private parseMode(lines: string[]): CliMode | CodexMode | null {
    return this.agent === 'codex' ? parseCodexMode(lines) : parseCliMode(lines);
  }

  /** Publish the mode the footer shows (and the modes seen so far) when it changed. */
  private noteMode(mode: CliMode | CodexMode | null): void {
    if (mode === null || mode === this.mode) return;
    this.mode = mode;
    this.modesSeen.add(mode);
    const names = this.modeNames;
    this.send([
      this.translator.custom('double0.modes', {
        currentModeId: mode,
        availableModes: [...this.modesSeen].map((id) => ({ id, name: names[id] ?? id })),
      }),
    ]);
  }

  /**
   * Press a key of the dialog on the tab's screen that no hook reports (a
   * numbered choice, or a key its hint names - claude-screen.ts ›
   * dialogKeyInput): only one the dialog shown now takes, read again from the
   * screen at the press - never bytes the caller chose.
   */
  async dialogKey(keyId: string): Promise<CliChatResult> {
    if (this.agent !== 'claude') return { error: 'No dialog to answer here.' };
    if (this.pending.size > 0) return { error: `${this.label} is waiting for an answer.` };
    const t = this.opts.terminal;
    await t.screenSettled(this.ptyId);
    const lines = t.screen(this.ptyId);
    const dialog = lines ? parseScreenDialog(lines, { any: true }) : null;
    const input = dialog ? dialogKeyInput(dialog, keyId) : null;
    if (input === null) return { error: 'The dialog moved on - look again.' };
    t.input(this.ptyId, input);
    // Show where the key moved the dialog as soon as the TUI repaints, not at
    // the next poll: the highlighted row follows the arrows as pressed (the
    // view sends the next key only after this one answered).
    await this.afterRepaint(lines!.join('\n'), DIALOG_KEY_REPAINT_MS);
    this.followScreenDialog();
    return { ok: true };
  }

  /**
   * Take Claude's queued prompts back to edit them in the chat - Claude's own
   * way: ↑ in its empty prompt box pulls every queued prompt into the box
   * ("Press up to edit queued messages"), then Ctrl+U clears the box line by
   * line until the screen shows it empty (2.1.319, probed). The text comes
   * from the queue the transcript names, never read back off the screen
   * (wrapped rows). Only while the box shows that placeholder: a draft typed
   * in the terminal is never touched.
   */
  async editQueue(): Promise<CliEditQueueResult> {
    if (this.agent !== 'claude' || !(this.translator instanceof ClaudeTranscriptTranslator)) {
      return { error: 'Edit the queue in the terminal.' };
    }
    const queued = this.translator.queued();
    if (queued.length === 0) return { error: 'Nothing is queued any more.' };
    const { alive } = await this.probe();
    if (!alive) return { error: `${this.label} is not running in this terminal.` };
    if (this.pending.size > 0 || this.dialogShown) {
      return { error: `${this.label} is waiting for an answer. Answer it first.` };
    }
    const t = this.opts.terminal;
    const read = async () => {
      await t.screenSettled(this.ptyId);
      return t.screen(this.ptyId);
    };
    let lines = await read();
    if (!lines || !promptBox(lines)?.queueHint) {
      return { error: `${this.label}'s input box is in use - edit the queue in the terminal.` };
    }
    t.input(this.ptyId, '\u001b[A');
    await this.afterRepaint(lines.join('\n'), DIALOG_KEY_REPAINT_MS);
    lines = await read();
    const pulled = lines ? promptBox(lines) : null;
    if (!pulled || pulled.empty) return { error: `${this.label} kept its queue - try again.` };
    // One Ctrl+U per line, and one for each line break between them.
    const lineCount = queued.join('\n').split('\n').length;
    for (let press = 0; press < lineCount * 2 + 4; press++) {
      const before = lines!.join('\n');
      t.input(this.ptyId, '\u0015');
      await this.afterRepaint(before, DIALOG_KEY_REPAINT_MS);
      lines = await read();
      if (lines && promptBox(lines)?.empty) return { ok: true, text: queued.join('\n') };
    }
    return { error: `Couldn't clear ${this.label}'s input box - finish the edit in the terminal.` };
  }

  /**
   * Answer an AskUserQuestion: `answers` maps each question's text to the
   * chosen label(s) (several joined with ", ") or the user's own words - the
   * shape Claude reads back from the tool's input.
   */
  async answer(requestId: string, answers: Record<string, string>): Promise<boolean> {
    const p = this.pending.get(Number(requestId));
    if (!p || p.kind !== 'question') return false;
    const asked = new Set(questionsOf(p.input).map((q) => q.question));
    const clean: Record<string, string> = {};
    for (const [question, value] of Object.entries(answers)) {
      if (!asked.has(question) || typeof value !== 'string' || value.length > MAX_ANSWER) {
        return false;
      }
      clean[question] = value;
    }
    if (Object.keys(clean).length === 0) return false;
    return this.writeAnswer(p.pid, `answer\n${JSON.stringify({ ...p.input, answers: clean })}\n`);
  }

  private async writeAnswer(pid: number, body: string): Promise<boolean> {
    if (this.answered.has(pid)) return false;
    const path = join(this.askDir, `${pid}.ans`);
    try {
      // Only for a hook still waiting: an answer left behind would be read by
      // a later hook that happens to get the same pid.
      await access(join(this.askDir, `${pid}.req`));
      await writeFile(`${path}.tmp`, body, 'utf8');
      await rename(`${path}.tmp`, path);
    } catch {
      return false;
    }
    this.answered.add(pid);
    this.answeredDialog = true;
    this.resolve(pid);
    return true;
  }

  // --- polling ---------------------------------------------------------------

  private fresh(): void {
    let n = 0;
    const genId = this.opts.genId ?? (() => `${Date.now().toString(36)}-${++n}`);
    const options = { threadId: this.ptyId, genId, now: this.opts.now };
    this.translator =
      this.agent === 'codex'
        ? new CodexRolloutTranslator(options)
        : new ClaudeTranscriptTranslator(options);
    // A new epoch per start-over: a view tells this conversation's live
    // chunks from a former one's, and where each belongs (chat-state.ts).
    this.epoch = randomUUID();
    this.chunks = [chatEpochChunk(this.epoch, (this.opts.now ?? Date.now)())];
    this.offset = 0;
    this.partial = Buffer.alloc(0);
    this.usageKey = '';
    this.mode = null;
    // Codex shows both of its modes from the start; Claude's cycle grows as seen.
    this.modesSeen = new Set<string>(
      this.agent === 'codex' ? Object.keys(CODEX_MODE_NAMES) : BASE_CLI_MODES,
    );
    this.commandsSent = false;
    this.cwdSent = '';
    this.subagents.clear();
    this.subagentsAt = 0;
    this.dialogShown = '';
    this.dialogSince = 0;
  }

  /**
   * Which CLI the tab runs, every poll, from the tab's usage capture: Codex
   * once it names a live Codex (the `codex` shim writes its own pid there
   * before it execs), Claude once it names Claude (our status line). Sticky
   * otherwise - a Codex that exited keeps its conversation on screen (and
   * says it is not running) until another CLI starts. On a switch the chat
   * starts over on the other CLI's conversation, its permission folder moves
   * with it - a hook asks only through its own CLI's record - and the header
   * names it.
   */
  private async followAgent(): Promise<void> {
    const next = (await this.detectAgent()) ?? this.agent;
    if (this.agentKnown && next === this.agent) return;
    const had = this.agentKnown;
    const previous = this.recordPath;
    this.agent = next;
    this.agentKnown = true;
    if (previous !== this.recordPath) {
      await rm(`${previous}.ask`, { recursive: true, force: true }).catch(() => undefined);
    }
    if (!this.disposed) await mkdir(this.askDir, { recursive: true }).catch(() => undefined);
    this.pending.clear();
    this.answered.clear();
    this.transcript = null;
    this.alive = null;
    this.fresh();
    if (had) this.send([], true);
    this.send([
      this.translator.custom('double0.agent', {
        name: AGENT_INFO[next].name,
        title: AGENT_INFO[next].name,
        version: null,
        images: true,
      }),
    ]);
  }

  /** The CLI the capture names (null = it says nothing new). */
  private async detectAgent(): Promise<CliAgent | null> {
    const path = this.codexRecord ? this.opts.usageFile?.(this.ptyId) : null;
    if (!path) return 'claude';
    let capture: ReturnType<typeof parseCapture>;
    try {
      capture = parseCapture(await readFile(path, 'utf8'));
    } catch {
      return null;
    }
    if (capture?.provider === 'claude') return 'claude';
    if (capture?.provider !== 'codex' || !capture.pid) return null;
    if (!this.pidAlive(capture.pid)) return null;
    this.codexPid = capture.pid;
    return 'codex';
  }

  private pidAlive(pid: number): boolean {
    return (this.opts.pidAlive ?? defaultPidAlive)(pid);
  }

  /** Tell views to reload from `chunks` (what `open` hands back). */
  resetViews(): void {
    this.opts.emit(this.ptyId, [], true);
  }

  private send(chunks: StreamChunk[], reset = false): void {
    if (reset) this.opts.emit(this.ptyId, [], true);
    if (chunks.length === 0) return;
    const at = { epoch: this.epoch, from: this.chunks.length };
    this.chunks.push(...chunks);
    this.opts.emit(this.ptyId, chunks, false, at);
  }

  private async probe(): Promise<{ alive: boolean; status: AgentStatus | null; busy: boolean }> {
    const t = this.opts.terminal;
    if (!t.exists(this.ptyId)) return { alive: false, status: null, busy: false };
    const [busy, status] = await Promise.all([
      t.foregroundBusy(this.ptyId).catch(() => false),
      t.agentStatus(this.ptyId).catch(() => null),
    ]);
    // Codex speaks no marker before its first prompt (SessionStart fires
    // lazily, 0.160.0) - and none at all until its hooks are trusted: its
    // own pid says it is up.
    if (this.agent === 'codex') {
      return {
        alive: busy && this.codexPid !== null && this.pidAlive(this.codexPid),
        status,
        busy,
      };
    }
    return { alive: busy && status !== null && (await this.claudeRuns()), status, busy };
  }

  /**
   * Claude's own process, as the SessionStart hook recorded it: a killed
   * Claude sends no SessionEnd, so the markers alone would still claim it -
   * and a prompt would be typed into whatever runs next. No record (a Claude
   * started before the hook recorded pids) → trust the markers.
   */
  private async claudeRuns(): Promise<boolean> {
    let pid: number;
    try {
      pid = Number((await readFile(`${this.recordPath}.pid`, 'utf8')).trim());
    } catch {
      return true;
    }
    if (!Number.isSafeInteger(pid) || pid <= 1) return true;
    return (this.opts.pidAlive ?? defaultPidAlive)(pid);
  }

  private async poll(): Promise<void> {
    try {
      await this.followAgent();
      await this.followTranscript();
      await this.followLiveness();
      await this.followRequests();
      this.followScreenDialog();
      await this.followUsage();
      await this.followCommands();
      this.followCwd();
      await this.followSubagents();
      if (this.alive && this.pending.size === 0) {
        const lines = this.opts.terminal.screen(this.ptyId);
        if (lines) this.noteMode(this.parseMode(lines));
      }
    } catch {
      // A file vanished mid-read: the next poll sees the new state.
    }
  }

  private async currentTranscript(): Promise<string | null> {
    try {
      const recorded = (await readFile(`${this.recordPath}.transcript`, 'utf8')).trim();
      if (recorded.endsWith('.jsonl')) return recorded;
    } catch {
      // Not recorded: a Claude launched before the hook wrote paths - or a
      // Codex before its first prompt (no rollout yet) or with its hooks
      // untrusted.
    }
    if (this.transcript || this.agent === 'codex') return this.transcript;
    // The search walks every project folder: not on every poll.
    if (Date.now() - this.searchedAt < SEARCH_EVERY_MS) return null;
    this.searchedAt = Date.now();
    const id = recordedClaudeSessionId(this.recordPath) ?? claudeSessionIdForPty(this.ptyId);
    if (!id) return null;
    const dirs = this.opts.configDirs ? this.opts.configDirs() : await defaultConfigDirs();
    return findTranscript(dirs, id);
  }

  private async followTranscript(): Promise<void> {
    const path = await this.currentTranscript();
    if (path !== this.transcript) {
      const had = this.transcript !== null;
      this.transcript = path;
      if (had) {
        this.fresh();
        this.alive = null;
        this.send([], true);
      }
    }
    if (!path) return;
    let size: number;
    try {
      size = (await stat(path)).size;
    } catch {
      return;
    }
    if (size < this.offset) {
      // Rewritten under us: start over.
      this.fresh();
      this.alive = null;
      this.send([], true);
    }
    this.behind = false;
    if (size === this.offset) return;
    const handle = await open(path, 'r');
    let bytes: Buffer;
    try {
      const buf = Buffer.alloc(Math.min(size - this.offset, READ_SLICE));
      const { bytesRead } = await handle.read(buf, 0, buf.length, this.offset);
      bytes = Buffer.concat([this.partial, buf.subarray(0, bytesRead)]);
      this.offset += bytesRead;
      this.behind = this.offset < size;
    } finally {
      await handle.close();
    }
    // Only whole lines are decoded: a line still being written - maybe cut
    // inside a multi-byte character - waits as bytes for the next poll.
    const end = bytes.lastIndexOf(0x0a);
    this.partial = Buffer.from(end < 0 ? bytes : bytes.subarray(end + 1));
    const whole = end < 0 ? '' : bytes.subarray(0, end).toString('utf8');
    const out: StreamChunk[] = [];
    for (const line of whole.split('\n')) {
      if (!line.trim()) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      out.push(...this.translator.feed(entry));
    }
    if (out.length > 0) this.lastData = Date.now();
    this.send(out);
  }

  /** A program runs in the tab's foreground (Claude before its first marker, too). */
  private foreground = false;

  private async followLiveness(): Promise<void> {
    const { alive, status, busy } = await this.probe();
    this.foreground = busy;
    if (status !== 'needs-input') this.answeredDialog = false;
    if (alive !== this.alive) {
      this.alive = alive;
      if (alive) {
        this.send([this.translator.custom('double0.session', {})]);
      } else {
        for (const pid of [...this.pending.keys()]) this.resolve(pid);
        // The exit clears the views' dialog: a later one is new to them.
        this.dialogShown = '';
        this.translator.agentExited();
        this.send([...this.translator.closeTurn(), this.translator.custom('double0.exit', {})]);
        return;
      }
    }
    // The markers say the turn is over and the transcript has gone quiet, yet
    // no `turn_duration` closed it (an older CLI, a hook-blocked stop).
    if (
      alive &&
      status === 'idle' &&
      this.translator.inTurn &&
      Date.now() - this.lastData > IDLE_CLOSE_MS
    ) {
      this.send(this.translator.closeTurn());
    }
  }

  private async followRequests(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.askDir);
    } catch {
      // Removed under us (the startup sweep of stale folders): followed tabs
      // keep theirs.
      if (!this.disposed) await mkdir(this.askDir, { recursive: true }).catch(() => undefined);
      return;
    }
    const live = new Set<number>();
    for (const name of names) {
      const m = /^(\d+)\.req$/.exec(name);
      if (!m) continue;
      const pid = Number(m[1]);
      if (!(await this.requestLive(pid, join(this.askDir, name)))) {
        // Its hook was killed hard: nothing will ever read an answer.
        await rm(join(this.askDir, name), { force: true }).catch(() => undefined);
        continue;
      }
      live.add(pid);
      if (!this.pending.has(pid) && !this.answered.has(pid)) {
        await this.readRequest(pid, join(this.askDir, name));
      }
    }
    for (const pid of [...this.pending.keys()]) {
      if (!live.has(pid)) this.resolve(pid);
    }
    for (const pid of [...this.answered]) {
      if (!live.has(pid)) this.answered.delete(pid);
    }
    for (const p of this.pending.values()) {
      if (p.shown) continue;
      p.toolCallId ??= this.translator.pendingToolCall(p.name, p.input);
      if (p.toolCallId || Date.now() - p.firstSeen > MATCH_GRACE_MS) this.show(p);
    }
  }

  /**
   * Wait (at most `maxMs`) for the tab's screen to differ from `before`, and
   * a beat more for the rest of that repaint. Pure waiting on the screen copy.
   */
  private async afterRepaint(before: string, maxMs: number): Promise<boolean> {
    const t = this.opts.terminal;
    // Counted in steps, not read off the clock: a clock held still (a test's)
    // must not wait forever.
    for (let step = 0; step * REPAINT_STEP_MS < maxMs && !this.disposed; step++) {
      await new Promise((r) => setTimeout(r, REPAINT_STEP_MS));
      await t.screenSettled(this.ptyId);
      if ((t.screen(this.ptyId)?.join('\n') ?? '') !== before) {
        await new Promise((r) => setTimeout(r, REPAINT_STEP_MS));
        await t.screenSettled(this.ptyId);
        return true;
      }
    }
    return false;
  }

  /** After a slash command typed from the chat: its picker shows as soon as it draws. */
  private async revealPicker(before: string): Promise<void> {
    let last = before;
    // A few repaints at most (the prompt's echo, then the picker).
    for (let round = 0; round < 4 && !this.disposed && !this.dialogShown; round++) {
      if (!(await this.afterRepaint(last, PICKER_REVEAL_MS))) return;
      last = this.opts.terminal.screen(this.ptyId)?.join('\n') ?? '';
      this.followScreenDialog();
    }
  }

  /** The screen dialog the views show (its JSON; '' = none). */
  private dialogShown = '';
  /** Since when a dialog has been on screen with no hook request open (0 = not). */
  private dialogSince = 0;

  /**
   * A dialog of Claude's own that no hook reports - the startup ones (new
   * MCP servers, the folder's trust): the view shows it as a card pointing
   * to the terminal, instead of "ready" (or "not running") over a TUI that
   * waits. Claude only:
   * Codex's dialogs are a composer that does not show (`parseCodexMode`).
   */
  private followScreenDialog(): void {
    let found: ScreenDialog | null = null;
    // Up, or not up YET: a Claude at the folder's trust dialog has sent no
    // marker (its hooks fire once the folder is trusted), but the program
    // runs and the screen shows the dialog.
    if (this.agent === 'claude' && (this.alive || this.foreground) && this.pending.size === 0) {
      const lines = this.opts.terminal.screen(this.ptyId);
      if (lines) found = parseScreenDialog(lines, { any: true });
    }
    if (!found) {
      this.dialogSince = 0;
      if (this.dialogShown) {
        this.dialogShown = '';
        this.send([this.translator.custom('double0.screen-dialog', {})]);
      }
      return;
    }
    const now = Date.now();
    // A slash command's picker shows at once: no hook will report it. Any
    // other dialog may be a permission one whose request comes a moment later.
    if (!this.dialogShown && !found.picker) {
      if (this.dialogSince === 0) this.dialogSince = now;
      if (now - this.dialogSince < SCREEN_DIALOG_SETTLE_MS) return;
    }
    const key = JSON.stringify(found);
    if (key === this.dialogShown) return;
    this.dialogShown = key;
    this.send([this.translator.custom('double0.screen-dialog', found)]);
  }

  /** Each subagent transcript followed: the call it runs for, how far it was read, its steps. */
  private readonly subagents = new Map<
    string,
    { toolCallId: string | null; offset: number; partial: Buffer; steps: string[]; total: number }
  >();
  private subagentsAt = 0;

  /**
   * What the running subagents do (Claude only): each writes its own
   * transcript under `<session>/subagents/agent-<id>.jsonl`, its
   * `.meta.json` naming the parent's tool call (`toolUseId`, read off CLI
   * 2.1.319). Their steps show in the call's card until its report lands.
   */
  private async followSubagents(): Promise<void> {
    if (this.agent !== 'claude' || !this.transcript) return;
    if (!(this.translator instanceof ClaudeTranscriptTranslator)) return;
    const open = new Set(this.translator.openAgentCalls());
    if (open.size === 0) return;
    if (Date.now() - this.subagentsAt < SUBAGENT_EVERY_MS) return;
    this.subagentsAt = Date.now();
    const dir = join(this.transcript.replace(/\.jsonl$/, ''), 'subagents');
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    const out: StreamChunk[] = [];
    for (const name of names) {
      if (!/^agent-[\w-]+\.jsonl$/.test(name)) continue;
      let sub = this.subagents.get(name);
      if (!sub) {
        let toolCallId: string | null;
        try {
          const meta = JSON.parse(
            await readFile(join(dir, name.replace(/\.jsonl$/, '.meta.json')), 'utf8'),
          );
          toolCallId = typeof meta?.toolUseId === 'string' ? meta.toolUseId : null;
        } catch {
          // Not written yet: asked again next time.
          continue;
        }
        sub = { toolCallId, offset: 0, partial: Buffer.alloc(0), steps: [], total: 0 };
        this.subagents.set(name, sub);
      }
      if (!sub.toolCallId || !open.has(sub.toolCallId)) continue;
      const before = sub.total;
      await this.readSubagent(join(dir, name), sub);
      if (sub.total !== before) {
        out.push(...this.translator.subagentSteps(sub.toolCallId, sub.steps, sub.total));
      }
    }
    this.send(out);
  }

  private async readSubagent(
    path: string,
    sub: { offset: number; partial: Buffer; steps: string[]; total: number },
  ): Promise<void> {
    let size: number;
    try {
      size = (await stat(path)).size;
    } catch {
      return;
    }
    if (size <= sub.offset) return;
    const handle = await open(path, 'r');
    let bytes: Buffer;
    try {
      const buf = Buffer.alloc(Math.min(size - sub.offset, READ_SLICE));
      const { bytesRead } = await handle.read(buf, 0, buf.length, sub.offset);
      sub.offset += bytesRead;
      bytes = Buffer.concat([sub.partial, buf.subarray(0, bytesRead)]);
    } finally {
      await handle.close();
    }
    // Whole lines only: one still being written waits as bytes.
    const end = bytes.lastIndexOf(0x0a);
    sub.partial = Buffer.from(end < 0 ? bytes : bytes.subarray(end + 1));
    const whole = end < 0 ? '' : bytes.subarray(0, end).toString('utf8');
    for (const line of whole.split('\n')) {
      if (!line.trim()) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      for (const title of subagentStepTitles(entry, this.translator.folder)) {
        sub.total += 1;
        sub.steps.push(title);
      }
    }
    // Only the latest are shown.
    if (sub.steps.length > 50) sub.steps.splice(0, sub.steps.length - 50);
  }

  /** The conversation's folder as the views know it ('' = not sent). */
  private cwdSent = '';

  /** The conversation's folder, once its transcript names it: the view's `@` mentions are relative to it. */
  private followCwd(): void {
    const folder = this.translator.folder;
    if (!folder || folder === this.cwdSent) return;
    this.cwdSent = folder;
    this.send([this.translator.custom('double0.cwd', { cwd: folder })]);
  }

  /** The `/` menu's commands were sent for this conversation. */
  private commandsSent = false;
  /** The config dir Claude reports running under (its status line capture). */
  private configDir: string | null = null;

  /** Claude's slash commands for the chat's `/` menu, once the folder is known. */
  private async followCommands(): Promise<void> {
    if (this.commandsSent) return;
    if (this.agent === 'codex') {
      this.commandsSent = true;
      this.send([this.translator.custom('double0.commands', { commands: CODEX_COMMANDS })]);
      return;
    }
    if (!this.translator.folder) return;
    this.commandsSent = true;
    const dir = this.configDir ?? join(homedir(), '.claude');
    const commands = await claudeCommands(this.translator.folder, dir).catch(() => []);
    this.send([this.translator.custom('double0.commands', { commands })]);
  }

  private usageKey = '';
  private usageAt = 0;

  /** Model and context use, from the status line capture (every couple of seconds). */
  private async followUsage(): Promise<void> {
    // Codex reports its model and context use in the rollout itself.
    const path = this.agent === 'claude' ? this.opts.usageFile?.(this.ptyId) : null;
    if (!path || Date.now() - this.usageAt < USAGE_EVERY_MS) return;
    this.usageAt = Date.now();
    let capture: ReturnType<typeof parseCapture>;
    try {
      capture = parseCapture(await readFile(path, 'utf8'));
    } catch {
      return;
    }
    if (capture?.dirEnv !== undefined) {
      this.configDir = resolveAgentDir('claude', capture.dirEnv, homedir());
    }
    const status = (capture?.status ?? null) as {
      model?: { display_name?: unknown };
      context_window?: { context_window_size?: unknown; used_percentage?: unknown };
    } | null;
    if (!status) return;
    const model = typeof status.model?.display_name === 'string' ? status.model.display_name : null;
    const size = Number(status.context_window?.context_window_size);
    const pct = Number(status.context_window?.used_percentage);
    const key = JSON.stringify([model, size, pct]);
    if (key === this.usageKey) return;
    this.usageKey = key;
    const out: StreamChunk[] = [
      this.translator.custom('double0.agent', {
        name: 'Claude Code',
        title: 'Claude Code',
        version: model,
        images: true,
      }),
    ];
    if (Number.isFinite(size) && size > 0 && Number.isFinite(pct)) {
      out.push(
        this.translator.custom('double0.usage', {
          used: Math.round((size * pct) / 100),
          size,
          cost: null,
        }),
      );
    }
    this.send(out);
  }

  private async readRequest(pid: number, path: string): Promise<void> {
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    } catch {
      return;
    }
    const name = typeof json.tool_name === 'string' ? json.tool_name : 'tool';
    const input =
      json.tool_input && typeof json.tool_input === 'object'
        ? (json.tool_input as Record<string, unknown>)
        : {};
    const codex = this.agent === 'codex';
    this.pending.set(pid, {
      pid,
      kind: codex
        ? 'tool'
        : name === 'AskUserQuestion'
          ? 'question'
          : name === 'ExitPlanMode'
            ? 'plan'
            : 'tool',
      toolCallId: null,
      name,
      input,
      // Only rule additions: a suggestion may also switch the permission mode
      // or add a directory, which the card's "Always allow" does not say.
      rules:
        !codex && Array.isArray(json.permission_suggestions)
          ? json.permission_suggestions.filter(
              (x) => !!x && typeof x === 'object' && (x as { type?: unknown }).type === 'addRules',
            )
          : [],
      firstSeen: Date.now(),
      shown: false,
    });
  }

  private show(p: Pending): void {
    p.shown = true;
    const out: StreamChunk[] = [];
    let toolCallId = p.toolCallId;
    if (!toolCallId) {
      // Not in the transcript (yet): the card gets the request's own detail.
      toolCallId = `permission-${p.pid}`;
      const call =
        this.translator instanceof CodexRolloutTranslator
          ? this.translator.requestToolCall(toolCallId, p.name, p.input)
          : claudeToolCall(toolCallId, p.name, p.input, '');
      out.push(
        this.translator.custom('double0.tool', {
          toolCallId,
          name: p.name,
          title: call.title,
          kind: call.kind,
          rawInput: p.input,
          ...(call.content ? { content: call.content } : {}),
        }),
      );
    }
    if (p.kind === 'question') {
      out.push(
        this.translator.custom('double0.question', {
          requestId: String(p.pid),
          toolCallId,
          questions: questionsOf(p.input),
        }),
      );
      this.send(out);
      return;
    }
    const options =
      this.agent === 'codex'
        ? [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            // Codex's own dialog has what the hook cannot answer: don't ask
            // again this session, allow a command prefix.
            {
              optionId: ANSWER_IN_TERMINAL,
              name: 'More options in the terminal',
              kind: 'reject_once',
            },
          ]
        : p.kind === 'plan'
          ? [
              { optionId: PLAN_ACCEPT_EDITS, name: 'Yes, auto-accept edits', kind: 'allow_always' },
              { optionId: PLAN_ASK, name: 'Yes, ask before edits', kind: 'allow_once' },
              { optionId: PLAN_KEEP, name: 'No, keep planning', kind: 'reject_once' },
            ]
          : [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              ...(p.rules.length > 0
                ? [{ optionId: 'always', name: alwaysLabel(p.rules), kind: 'allow_always' }]
                : []),
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ];
    out.push(
      this.translator.custom('double0.permission', {
        requestId: String(p.pid),
        toolCallId,
        title: null,
        options,
      }),
    );
    this.send(out);
  }

  private resolve(pid: number): void {
    const p = this.pending.get(pid);
    if (!p) return;
    this.pending.delete(pid);
    if (p.shown) {
      this.send([
        this.translator.custom('double0.permission-resolved', { requestId: String(pid) }),
      ]);
    }
  }
}

export type ChatQuestion = {
  question: string;
  header: string | null;
  multiSelect: boolean;
  options: Array<{ label: string; description: string | null }>;
};

/** AskUserQuestion's questions, as the question card shows them. */
export function questionsOf(input: Record<string, unknown>): ChatQuestion[] {
  const list = Array.isArray(input.questions) ? input.questions : [];
  return list.flatMap((raw) => {
    const q = (raw ?? {}) as Record<string, unknown>;
    if (typeof q.question !== 'string' || !q.question) return [];
    const options = (Array.isArray(q.options) ? q.options : []).flatMap((o) => {
      const opt = (o ?? {}) as Record<string, unknown>;
      return typeof opt.label === 'string'
        ? [
            {
              label: opt.label,
              description: typeof opt.description === 'string' ? opt.description : null,
            },
          ]
        : [];
    });
    return [
      {
        question: q.question,
        header: typeof q.header === 'string' ? q.header : null,
        multiSelect: q.multiSelect === true,
        options,
      },
    ];
  });
}

/** "Always allow" names what it adds: `Always allow Bash(npm test)`. */
export function alwaysLabel(rules: unknown[]): string {
  const names = rules.flatMap((r) => {
    const list = (r as { rules?: unknown }).rules;
    return Array.isArray(list)
      ? list.map((x) => {
          const { toolName, ruleContent } = x as { toolName?: unknown; ruleContent?: unknown };
          if (typeof toolName !== 'string') return '';
          return typeof ruleContent === 'string' && ruleContent
            ? `${toolName}(${ruleContent.length > 60 ? `${ruleContent.slice(0, 60)}…` : ruleContent})`
            : toolName;
        })
      : [];
  });
  const shown = names.filter(Boolean);
  return shown.length > 0 ? `Always allow ${shown.join(', ')}` : 'Always allow';
}

/** Every followed tab's CLI chat. */
export class CliChats implements CliChatsApi {
  private readonly watchers = new Map<string, CliChatWatcher>();
  private readonly starting = new Map<string, Promise<CliChatWatcher | null>>();

  /** The windows showing each followed tab's chat; none (after a grace) → stop following. */
  private readonly viewers = new Map<string, Set<string>>();
  private readonly releaseTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly opts: CliChatOptions) {}

  /**
   * Follow a tab (idempotent) and hand back everything so far; null when the
   * tab has no record. `viewer` (a window id) shows it until `release`.
   */
  async open(ptyId: string, viewer?: string): Promise<StreamChunk[] | null> {
    const w = await this.watcherFor(ptyId);
    if (!w) return null;
    if (viewer !== undefined) {
      let set = this.viewers.get(ptyId);
      if (!set) this.viewers.set(ptyId, (set = new Set()));
      set.add(viewer);
      clearTimeout(this.releaseTimers.get(ptyId));
      this.releaseTimers.delete(ptyId);
    }
    // A long transcript loads slice by slice (yielding between them).
    for (let i = 0; i < 1000; i++) {
      await w.tick();
      if (!w.behind) break;
    }
    return [...w.chunks];
  }

  /**
   * A followed tab's chunks `from` to `to` (what `open` handed back is
   * `[0, its length)`) - the pages after the first of a history too big for
   * one daemon reply. Null when the tab is not followed.
   */
  history(ptyId: string, from: number, to: number, epoch?: string): StreamChunk[] | null {
    const chunks = this.watchers.get(ptyId)?.chunks;
    if (!chunks) return null;
    // Started over since the first page: these pages belong to another
    // conversation (its reset reloads the views).
    if (epoch !== undefined && chatEpochOf(chunks) !== epoch) return null;
    return chunks.slice(from, to);
  }

  async prompt(ptyId: string, text: string, images: ChatImage[] = []): Promise<CliChatResult> {
    const fresh = !this.watchers.has(ptyId) && !this.starting.has(ptyId);
    const w = await this.watcherFor(ptyId);
    // A new watcher re-emits the conversation from its start: a view still
    // showing the old one (its watcher went after the grace) reloads instead
    // of appending it twice (review, 2026-10-06).
    if (w && fresh) w.resetViews();
    // Followed only while a window shows it: one created here (a prompt after
    // the release grace) goes again if no view comes back.
    if (w && !this.viewers.has(ptyId)) this.armRelease(ptyId);
    return w ? w.prompt(text, images) : { error: 'This terminal has no Claude conversation.' };
  }

  async cancel(ptyId: string): Promise<boolean> {
    return (await this.watchers.get(ptyId)?.cancel()) ?? false;
  }

  async respond(ptyId: string, requestId: string, optionId: string | null): Promise<boolean> {
    return (await this.watchers.get(ptyId)?.respond(requestId, optionId)) ?? false;
  }

  async setMode(ptyId: string, modeId: string): Promise<CliChatResult> {
    const w = this.watchers.get(ptyId);
    return w ? w.setMode(modeId) : { error: 'This terminal has no Claude conversation.' };
  }

  async dialogKey(ptyId: string, keyId: string): Promise<CliChatResult> {
    const w = this.watchers.get(ptyId);
    return w ? w.dialogKey(keyId) : { error: 'This terminal has no Claude conversation.' };
  }

  async editQueue(ptyId: string): Promise<CliEditQueueResult> {
    const w = this.watchers.get(ptyId);
    return w ? w.editQueue() : { error: 'This terminal has no Claude conversation.' };
  }

  async answer(
    ptyId: string,
    requestId: string,
    answers: Record<string, string>,
  ): Promise<boolean> {
    return (await this.watchers.get(ptyId)?.answer(requestId, answers)) ?? false;
  }

  /** Window `viewer` no longer shows the tab's chat. */
  release(ptyId: string, viewer: string): void {
    const set = this.viewers.get(ptyId);
    if (!set?.delete(viewer) || set.size > 0) return;
    this.viewers.delete(ptyId);
    this.armRelease(ptyId);
  }

  /** Stop following the tab after the grace, unless a window shows it by then. */
  private armRelease(ptyId: string): void {
    clearTimeout(this.releaseTimers.get(ptyId));
    this.releaseTimers.set(
      ptyId,
      setTimeout(() => {
        this.releaseTimers.delete(ptyId);
        if (!this.viewers.has(ptyId)) void this.close(ptyId);
      }, this.opts.releaseGraceMs ?? RELEASE_GRACE_MS),
    );
  }

  /** A window closed: it shows nothing any more. */
  releaseViewer(viewer: string): void {
    this.releaseViewers((v) => v === viewer);
  }

  /** Every viewer that matches is gone (a daemon client disconnected: all its windows). */
  releaseViewers(match: (viewer: string) => boolean): void {
    for (const [ptyId, set] of [...this.viewers]) {
      for (const v of [...set]) if (match(v)) this.release(ptyId, v);
    }
  }

  /**
   * The tab closed: stop following it. `keepAsk`: the tab is followed on
   * elsewhere (the session daemon) - its waiting requests stay.
   */
  async close(ptyId: string, opts: { keepAsk?: boolean } = {}): Promise<void> {
    clearTimeout(this.releaseTimers.get(ptyId));
    this.releaseTimers.delete(ptyId);
    this.viewers.delete(ptyId);
    // Out of the map before any await: an open in between starts a fresh
    // watcher instead of joining the one being disposed.
    const w = this.watchers.get(ptyId);
    this.watchers.delete(ptyId);
    const starting = this.starting.get(ptyId);
    await w?.dispose(opts);
    const late = await starting?.catch(() => null);
    if (late && this.watchers.get(ptyId) === late) {
      this.watchers.delete(ptyId);
      await late.dispose(opts);
    }
  }

  async disposeAll(): Promise<void> {
    await Promise.all([...this.watchers.keys()].map((id) => this.close(id)));
  }

  private watcherFor(ptyId: string): Promise<CliChatWatcher | null> {
    const existing = this.watchers.get(ptyId);
    if (existing) return Promise.resolve(existing);
    const inFlight = this.starting.get(ptyId);
    if (inFlight) return inFlight;
    const tabId = claudeSessionIdForPty(ptyId);
    if (!tabId) return Promise.resolve(null);
    const made = (async () => {
      const w = new CliChatWatcher(
        ptyId,
        claudeSessionRecordPath(this.opts.recordsDir, tabId),
        this.opts.codexRecordsDir
          ? claudeSessionRecordPath(this.opts.codexRecordsDir, tabId)
          : null,
        this.opts,
      );
      await w.start();
      this.watchers.set(ptyId, w);
      return w;
    })().finally(() => this.starting.delete(ptyId));
    this.starting.set(ptyId, made);
    return made;
  }
}

/**
 * `.ask` folders left by an app that quit while following tabs: their hooks
 * would file requests nobody reads (harmless - the TUI answers - but each
 * would wait out its full timeout). Run once at startup, once the live
 * terminals are known: the folders of tabs still running are kept - a daemon
 * watcher may still be using one, its pending request with it (review,
 * 2026-10-06). A watcher here recreates its folder if it was swept anyway.
 */
export async function removeStaleAskDirs(
  recordsDir: string,
  livePtyIds: Iterable<string> = [],
): Promise<void> {
  const keep = new Set<string>();
  for (const id of livePtyIds) {
    const tab = claudeSessionIdForPty(id);
    if (tab) keep.add(`${tab}.ask`);
  }
  let names: string[];
  try {
    names = await readdir(recordsDir);
  } catch {
    return;
  }
  await Promise.all(
    names
      .filter((n) => n.endsWith('.ask') && !keep.has(n))
      .map((n) => rm(join(recordsDir, n), { recursive: true, force: true }).catch(() => undefined)),
  );
}
