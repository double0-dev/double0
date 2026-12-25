/**
 * Claude Code's own transcript → the chat stream.
 * The `claude` a terminal tab runs writes every
 * entry of its conversation to `<config>/projects/<cwd slug>/<session>.jsonl`;
 * this maps those entries onto ACP session updates and lets `AcpTranslator`
 * turn them into the same AG-UI chunks an ACP chat streams - so the chat view,
 * the tool cards and the diffs render a CLI conversation unchanged, without
 * the Agent SDK in between.
 *
 * The transcript is Claude's internal format, not a contract: everything here
 * is read leniently, and an entry this does not know is skipped, never fatal.
 * Shapes verified against CLI 2.1.288 / 2.1.289 transcripts:
 *
 * - `user` with string content: a typed prompt, a slash command
 *   (`<command-name>`), `!` bash mode (`<bash-input>` / `<bash-stdout>`), a
 *   local command's output (`<local-command-stdout>`) or a background task's
 *   notification (`origin.kind` `task-notification`, read as a notice).
 * - `user` with block content: tool results (`tool_result`), or a prompt with
 *   pasted images (`text` + `image` blocks).
 * - `assistant`: ONE content block per entry (`text`, `thinking` - usually
 *   empty, its text withheld - or `tool_use`); a message's blocks share
 *   `message.id`.
 * - `system` `turn_duration`: the turn ended. `local_command`: a slash
 *   command and its output. `compact_boundary`: the context was compacted.
 * - `ai-title`: the conversation's title.
 * - Background work (2.1.3xx): a tool result whose `toolUseResult` names a
 *   task that runs on - `backgroundTaskId` (a `run_in_background` Bash, or
 *   one moved there by its timeout), `agentId` + `isAsync` (a background
 *   Agent), `taskId` (a Monitor), `resumedAgentId` (SendMessage woke a
 *   finished agent) or, for an MCP tool, "moved to the background as task
 *   <id>" in its text. It ends with a `<task-notification>` (a `user`
 *   entry, or a `queued_command` attachment of `origin.kind`
 *   `task-notification` when it landed mid-turn - 2.1.321) that carries a
 *   `<status>` (a Monitor's events carry none; an agent "stopped with
 *   background work of its own still running" goes on), a TaskStop /
 *   KillShell result, or the process: a `SessionStart` `startup` / `resume`
 *   hook entry opens a new one, and nothing of the last survives it. A
 *   `task_status` attachment (after a compaction) restates one.
 * - `isSidechain` / `isMeta` / `isCompactSummary` entries are not the
 *   conversation the user sees.
 *
 * Pure: no I/O, ids from the injected generator.
 */
import type { SessionUpdate, ToolCallContent, ToolKind } from '@agentclientprotocol/sdk/unstable';
import type { StreamChunk } from '@tanstack/ai';
import { relativeWithin } from '../../../src/main/path-within';
import { AcpTranslator, type ChatImage } from './acp-translate';
import { BackgroundTasks } from './background-tasks';
import type { ChatBackgroundKind } from './chat-state';

export type ClaudeTranscriptOptions = {
  threadId: string;
  genId: () => string;
  /**
   * The conversation's folder: tool titles show paths relative to it. Unset =
   * the first entry's own `cwd` (every conversation entry carries one).
   */
  cwd?: string;
  now?: () => number;
};

/** The steps of a running subagent its card shows (the latest; the rest are counted). */
export const SUBAGENT_STEPS_SHOWN = 8;

/**
 * The steps in one entry of a subagent's own transcript: the titles of the
 * tools it calls, as its parent's tool cards would name them.
 */
export function subagentStepTitles(entry: unknown, cwd: string): string[] {
  const e = rec(entry);
  if (e.type !== 'assistant') return [];
  const content = rec(e.message).content;
  if (!Array.isArray(content)) return [];
  return content.map(rec).flatMap((b) => {
    if (b.type !== 'tool_use') return [];
    const name = str(b.name);
    if (!name || name === 'SubagentHandback') return [];
    const title = claudeToolCall(str(b.id) ?? '', name, rec(b.input), cwd).title;
    return title ? [title.replace(/\s+/g, ' ').slice(0, 160)] : [];
  });
}

/** A pasted image past this (base64 length) is left out of the chat stream. */
const MAX_IMAGE_DATA = 5 * 1024 * 1024;
/** Files past this (characters) show the edited fragment, not a whole-file diff. */
export const MAX_WHOLE_FILE_DIFF = 128 * 1024;
/** Entry uuids remembered against a re-read (Claude never rewrites, but a reset may re-feed). */
const MAX_SEEN = 5000;

type Block = Record<string, unknown>;

function rec(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** The text between `<tag>` and `</tag>`, or null. */
function tagged(text: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text);
  return m ? m[1] : null;
}

// CSI / OSC sequences a local command's output may carry (its TUI colors).
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;

function plain(text: string): string {
  return text.replace(ANSI, '').trim();
}

/** A tool result's text: a string, or the text of its blocks. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      const block = rec(b);
      if (block.type === 'text') return str(block.text) ?? '';
      if (block.type === 'image') return '[image]';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function imageOf(block: Block): ChatImage | null {
  const source = rec(block.source);
  const data = str(source.data);
  const mimeType = str(source.media_type);
  if (source.type !== 'base64' || !data || !mimeType || data.length > MAX_IMAGE_DATA) return null;
  return { mimeType, data };
}

/**
 * A paste as Claude Code records it in a prompt: wrapped in
 * `<pasted_content id="…">` … `</pasted_content id="…">` (the closing tag
 * repeats the id). The user typed none of it - shown, the tags sat in the
 * chat's prompt bubble around a pasted link.
 */
const PASTED =
  /<pasted_content(?:\s+id="[^"]*")?>\n?([\s\S]*?)\n?<\/pasted_content(?:\s+id="[^"]*")?>/g;

/** A prompt's text with every paste's wrapper taken off, its content kept. */
export function unwrapPastes(text: string): string {
  return text.replace(PASTED, '$1').trim();
}

/** A prompt's text and images: a plain string, or content blocks. */
function promptOf(prompt: unknown): { text: string; images: ChatImage[] } {
  if (typeof prompt === 'string') return { text: unwrapPastes(prompt), images: [] };
  if (!Array.isArray(prompt)) return { text: '', images: [] };
  const blocks = prompt.map(rec);
  const text = blocks
    .filter((b) => b.type === 'text')
    .map((b) => str(b.text) ?? '')
    .join('\n');
  const images = blocks.filter((b) => b.type === 'image').flatMap((b) => imageOf(b) ?? []);
  return { text: unwrapPastes(text), images };
}

const INTERRUPTED = /^\[Request interrupted by user/;

/** An MCP tool (or a command) Claude moved to the background after its timeout. */
const MOVED_TO_BACKGROUND = /moved to the background (?:as task ([\w-]+)|\(ID: ([\w-]+)\))/;
/** A notification about an agent that is still running its own background work. */
const STILL_RUNNING = /background work of its own still running/i;
/** Agent ids remembered for their titles (SendMessage wakes one by id alone). */
const MAX_AGENT_TITLES = 200;

/** The kind a `task_status` attachment's `taskType` names. */
function taskKind(taskType: string | null): ChatBackgroundKind {
  if (taskType === 'local_bash') return 'shell';
  if (taskType === 'local_agent' || taskType === 'remote_agent') return 'agent';
  if (taskType === 'monitor' || taskType === 'local_monitor') return 'monitor';
  return 'task';
}

/**
 * How a Claude tool call shows: ACP kind, a headline title, the files it
 * touches and - for edits - the diff, from the input alone (the result may
 * later replace it with a whole-file diff, see `editDiff`).
 */
export function claudeToolCall(
  id: string,
  name: string,
  input: Record<string, unknown>,
  cwd: string,
): Extract<SessionUpdate, { sessionUpdate: 'tool_call' }> {
  const rel = (path: string) => relativeWithin(path, cwd);
  const filePath = str(input.file_path) ?? str(input.notebook_path);
  const locations = filePath ? [{ path: filePath }] : undefined;
  let kind: ToolKind = 'other';
  let title = name;
  let content: ToolCallContent[] | undefined;
  switch (name) {
    case 'Bash':
      kind = 'execute';
      // Named as the terminal names it: by its description (the command
      // itself shows when the card opens).
      title = str(input.description) || str(input.command) || 'Run a command';
      break;
    case 'BashOutput':
    case 'KillShell':
      kind = 'execute';
      break;
    case 'Read':
      kind = 'read';
      title = filePath ? `Read ${rel(filePath)}` : 'Read';
      break;
    case 'Edit':
      kind = 'edit';
      title = filePath ? `Edit ${rel(filePath)}` : 'Edit';
      if (filePath) {
        content = [
          {
            type: 'diff',
            path: filePath,
            oldText: str(input.old_string) ?? '',
            newText: str(input.new_string) ?? '',
          },
        ];
      }
      break;
    case 'MultiEdit':
      kind = 'edit';
      title = filePath ? `Edit ${rel(filePath)}` : 'Edit';
      if (filePath && Array.isArray(input.edits)) {
        content = input.edits.map((e) => ({
          type: 'diff' as const,
          path: filePath,
          oldText: str(rec(e).old_string) ?? '',
          newText: str(rec(e).new_string) ?? '',
        }));
      }
      break;
    case 'Write':
      kind = 'edit';
      title = filePath ? `Write ${rel(filePath)}` : 'Write';
      if (filePath) {
        content = [
          { type: 'diff', path: filePath, oldText: null, newText: str(input.content) ?? '' },
        ];
      }
      break;
    case 'NotebookEdit':
      kind = 'edit';
      title = filePath ? `Edit ${rel(filePath)}` : 'Edit notebook';
      break;
    case 'Glob':
      kind = 'search';
      title = `Find ${str(input.pattern) ?? ''}`.trim();
      break;
    case 'Grep':
      kind = 'search';
      title = `Search ${str(input.pattern) ?? ''}`.trim();
      break;
    case 'WebFetch':
      kind = 'fetch';
      title = `Fetch ${str(input.url) ?? ''}`.trim();
      break;
    case 'WebSearch':
      kind = 'fetch';
      title = `Search the web: ${str(input.query) ?? ''}`;
      break;
    case 'Task':
    case 'Agent':
      kind = 'think';
      title = str(input.description) ?? 'Run an agent';
      break;
    case 'TodoWrite':
      kind = 'think';
      title = 'Update the plan';
      break;
    case 'Skill': {
      // Named by the skill it loads, as the terminal shows it (`Skill(verify)`).
      const skill = str(input.skill) ?? str(input.command) ?? str(input.name);
      title = skill ? `Skill: ${skill.replace(/^\//, '')}` : 'Skill';
      break;
    }
    case 'ExitPlanMode':
      kind = 'switch_mode';
      title = 'Ready to code?';
      break;
    case 'AskUserQuestion':
      kind = 'other';
      title = 'Asks you a question (answer in the terminal)';
      break;
    default:
      title = name.startsWith('mcp__') ? name.split('__').slice(1).join(': ') : name;
  }
  return {
    sessionUpdate: 'tool_call',
    toolCallId: id,
    name,
    title,
    kind,
    status: 'pending',
    rawInput: input,
    ...(content ? { content } : {}),
    ...(locations ? { locations } : {}),
  };
}

/**
 * The whole-file diff of an edit, from the result Claude recorded with it
 * (`toolUseResult.originalFile`): line numbers and context then match the
 * file, not the edited fragment. Null when the result has no original.
 */
export function editDiff(name: string, input: Block, result: Block): ToolCallContent | null {
  const path = str(input.file_path);
  const original = str(result.originalFile);
  // A big file keeps the input's fragment diff: two whole copies of it per
  // edit would pile up in every window's chat for the tab's lifetime.
  if (!path || original === null || original.length > MAX_WHOLE_FILE_DIFF) return null;
  if (name === 'Write') {
    const content = str(input.content);
    return content === null ? null : { type: 'diff', path, oldText: original, newText: content };
  }
  const edits =
    name === 'MultiEdit' && Array.isArray(input.edits)
      ? input.edits.map(rec)
      : name === 'Edit'
        ? [input]
        : null;
  if (!edits) return null;
  let text = original;
  for (const e of edits) {
    const from = str(e.old_string);
    const to = str(e.new_string);
    if (from === null || to === null || !text.includes(from)) return null;
    text = e.replace_all === true ? text.split(from).join(to) : text.replace(from, () => to);
  }
  return { type: 'diff', path, oldText: original, newText: text };
}

/** TodoWrite's list as an ACP plan. */
function planOf(input: Block): SessionUpdate | null {
  if (!Array.isArray(input.todos)) return null;
  const entries = input.todos.map(rec).flatMap((t) => {
    const content = str(t.content);
    const status = str(t.status);
    if (!content || !status) return [];
    const s = status === 'completed' || status === 'in_progress' ? status : 'pending';
    return [
      {
        content,
        status: s as 'pending' | 'in_progress' | 'completed',
        priority: 'medium' as const,
      },
    ];
  });
  return { sessionUpdate: 'plan', entries };
}

/** A queue entry Claude wrote for itself, never typed by the user (2.1.321). */
const CLAUDE_HAND_BACK = /^<(task-notification|agent-message)[\s>]/;

export class ClaudeTranscriptTranslator {
  private readonly acp: AcpTranslator;
  private cwd: string;
  private readonly seen = new Set<string>();
  /**
   * Claude's input queue (prompts typed while it works), from the
   * `queue-operation` entries: shown above the chat's input until taken.
   */
  private queue: string[] = [];

  /**
   * The prompts waiting in Claude's queue now, oldest first. Claude queues
   * its own hand-backs there too (a background task's `<task-notification>`,
   * a subagent's `<agent-message>`) while a turn runs; they stay in `queue`
   * so a `dequeue` shifts the right entry, but they are no prompt of the
   * user's - shown, the raw XML sat above the input as QUEUED.
   */
  queued(): string[] {
    return this.queue.filter((q) => !CLAUDE_HAND_BACK.test(q)).map(unwrapPastes);
  }
  /** What Claude runs in the background (background-tasks.ts). */
  private readonly background = new BackgroundTasks();
  /** Agent titles by agent id, for one SendMessage wakes again. */
  private readonly agentTitles = new Map<string, string>();

  /**
   * Claude exited: its background work went with it. The view clears its
   * list on `double0.exit` itself; this keeps a later Claude on the same
   * conversation from starting with the old list.
   */
  agentExited(): void {
    this.background.clear();
    this.background.changed();
  }
  /** Tool calls by id: name + input, for the result's whole-file diff and permission matching. */
  private readonly calls = new Map<string, { name: string; input: Block; done: boolean }>();

  constructor(opts: ClaudeTranscriptOptions) {
    this.acp = new AcpTranslator({ threadId: opts.threadId, genId: opts.genId, now: opts.now });
    this.cwd = opts.cwd ?? '';
  }

  get inTurn(): boolean {
    return this.acp.inTurn;
  }

  /** The conversation's folder, once an entry named it ('' until then). */
  get folder(): string {
    return this.cwd;
  }

  /** The subagent calls (`Agent`, `Task`) still running: their steps show in their cards. */
  openAgentCalls(): string[] {
    const out: string[] = [];
    for (const [id, c] of this.calls) {
      if (!c.done && (c.name === 'Agent' || c.name === 'Task')) out.push(id);
    }
    return out;
  }

  /**
   * A running subagent's steps (`claude-cli-chat.ts` tails its own transcript
   * under `<session>/subagents/`), as its card's output until its report
   * lands - which replaces them. The last `SUBAGENT_STEPS_SHOWN` steps, the
   * count of the earlier ones before them.
   */
  subagentSteps(toolCallId: string, steps: string[], total: number): StreamChunk[] {
    const call = this.calls.get(toolCallId);
    if (!call || call.done || steps.length === 0) return [];
    const shown = steps.slice(-SUBAGENT_STEPS_SHOWN);
    const earlier = total - shown.length;
    const text = [
      ...(earlier > 0 ? [`… ${earlier} earlier step${earlier === 1 ? '' : 's'}`] : []),
      ...shown.map((s) => `• ${s}`),
    ].join('\n');
    return this.acp.update({
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'in_progress',
      content: [{ type: 'content', content: { type: 'text', text } }],
    });
  }

  /** A `double0.*` event, for the watcher's own (liveness, permissions). */
  custom(name: string, value: Record<string, unknown>): StreamChunk {
    return this.acp.custom(name, value);
  }

  /** Close a turn the transcript left open (Claude exited mid-turn, or went idle). */
  closeTurn(): StreamChunk[] {
    return this.acp.closeRun();
  }

  /**
   * The open tool call a permission request is about: the latest one not yet
   * finished with this name and input (the request names no tool_use_id).
   */
  pendingToolCall(name: string, input: unknown): string | null {
    const key = JSON.stringify(input ?? {});
    let found: string | null = null;
    let byName: string | null = null;
    for (const [id, call] of this.calls) {
      if (call.done || call.name !== name) continue;
      byName = id;
      if (JSON.stringify(call.input) === key) found = id;
    }
    // A request may carry less than the call (ExitPlanMode's has no plan - CLI
    // 2.1.289): an empty one names the latest open call of its tool.
    return found ?? (key === '{}' ? byName : null);
  }

  /** Translate one transcript line (already parsed). */
  feed(raw: unknown): StreamChunk[] {
    const entry = rec(raw);
    const uuid = str(entry.uuid);
    if (uuid) {
      if (this.seen.has(uuid)) return [];
      this.seen.add(uuid);
      if (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.values().next().value as string);
    }
    if (!this.cwd && typeof entry.cwd === 'string') this.cwd = entry.cwd;
    if (entry.isSidechain === true || entry.isCompactSummary === true) return [];
    switch (entry.type) {
      case 'user':
        return entry.isMeta === true ? [] : this.user(entry);
      case 'assistant':
        return this.assistant(entry);
      case 'system':
        return this.system(entry);
      case 'queue-operation':
        return this.queueOp(entry);
      case 'attachment': {
        const a = rec(entry.attachment);
        if (a.type === 'hook_success' || a.type === 'task_status') return this.backgroundEntry(a);
        // A queued prompt Claude took in mid-turn. With a pasted image its
        // `prompt` is content blocks (text + image), not a string.
        if (a.type !== 'queued_command') return [];
        const origin = str(rec(a.origin).kind);
        // A background task's notification that landed while Claude was busy
        // (2.1.321 writes most of them so): it ends its task as the `user`
        // entry does. Skipped, finished agents stayed listed for good.
        if (origin === 'task-notification' || a.commandMode === 'task-notification') {
          return typeof a.prompt === 'string' ? this.taskNotice(a.prompt) : [];
        }
        if (origin && origin !== 'human') return [];
        const { text, images } = promptOf(a.prompt);
        if (!text && images.length === 0) return [];
        return this.acp.interject(text, images);
      }
      case 'ai-title': {
        const title = str(entry.aiTitle);
        return title ? [this.acp.custom('double0.info', { title })] : [];
      }
      default:
        return [];
    }
  }

  // --- entries ---------------------------------------------------------------

  /** `double0.background` with the whole list, when it changed. */
  private backgroundChunks(): StreamChunk[] {
    const tasks = this.background.changed();
    return tasks ? [this.acp.custom('double0.background', { tasks })] : [];
  }

  /** A new Claude process (its SessionStart hook ran), or a task restated after a compaction. */
  private backgroundEntry(a: Block): StreamChunk[] {
    if (a.type === 'hook_success') {
      if (a.hookEvent !== 'SessionStart') return [];
      const hook = str(a.hookName) ?? '';
      if (hook !== 'SessionStart:startup' && hook !== 'SessionStart:resume') return [];
      this.background.clear();
      return this.backgroundChunks();
    }
    const id = str(a.taskId);
    if (!id) return [];
    if (a.status === 'running') {
      this.background.start(id, taskKind(str(a.taskType)), str(a.description) ?? '');
    } else this.background.end(id);
    return this.backgroundChunks();
  }

  /** A tool result that started background work, woke an agent or stopped a task. */
  private noteBackground(
    name: string,
    input: Block,
    toolCallId: string,
    result: Block,
    text: string,
  ): void {
    if (name === 'TaskStop' || name === 'KillShell' || name === 'KillBash') {
      const id = str(result.task_id) ?? str(input.task_id) ?? str(input.shell_id);
      if (id) this.background.end(id);
      return;
    }
    const shell = str(result.backgroundTaskId);
    if (shell) {
      this.background.start(shell, 'shell', str(input.description) || str(input.command) || '');
      return;
    }
    const agentId = str(result.agentId);
    if (agentId) {
      const title = str(result.description) || str(input.description) || 'Agent';
      this.agentTitles.delete(agentId);
      this.agentTitles.set(agentId, title);
      if (this.agentTitles.size > MAX_AGENT_TITLES) {
        this.agentTitles.delete(this.agentTitles.keys().next().value as string);
      }
      // A foreground agent's result names it too - finished already.
      if (result.isAsync === true || result.status === 'async_launched') {
        this.background.start(agentId, 'agent', title);
      }
      return;
    }
    const resumed = str(result.resumedAgentId) ?? str(result.revivedAgentId);
    if (resumed) {
      this.background.start(resumed, 'agent', this.agentTitles.get(resumed) ?? 'Agent');
      return;
    }
    const title = () =>
      str(input.description) || claudeToolCall(toolCallId, name, input, this.cwd).title;
    const taskId = str(result.taskId);
    if (taskId) {
      this.background.start(taskId, name === 'Monitor' ? 'monitor' : 'task', title());
      return;
    }
    const moved = MOVED_TO_BACKGROUND.exec(text);
    const movedId = moved ? (moved[1] ?? moved[2]) : null;
    if (movedId) this.background.start(movedId, name === 'Bash' ? 'shell' : 'task', title());
  }

  private queueOp(entry: Block): StreamChunk[] {
    const before = this.queued().join('\u0000');
    const content = str(entry.content);
    switch (entry.operation) {
      case 'enqueue':
        if (content) this.queue.push(content);
        break;
      case 'dequeue':
        this.queue.shift();
        break;
      case 'remove': {
        const i = content === null ? -1 : this.queue.indexOf(content);
        if (i >= 0) this.queue.splice(i, 1);
        break;
      }
      case 'popAll':
        this.queue = [];
        break;
      default:
        return [];
    }
    const items = this.queued();
    if (items.join('\u0000') === before) return [];
    return [this.acp.custom('double0.queue', { items })];
  }

  private user(entry: Block): StreamChunk[] {
    const message = rec(entry.message);
    const content = message.content;
    const origin = str(rec(entry.origin).kind);
    // A background task finished (a command or agent the turn left running):
    // the transcript tells Claude so - the view says it as a notice.
    if (
      origin === 'task-notification' ||
      (typeof content === 'string' && content.startsWith('<task-notification>'))
    ) {
      return typeof content === 'string' ? this.taskNotice(content) : [];
    }
    if (origin && origin !== 'human') return [];
    if (typeof content === 'string') return this.userText(content);
    if (!Array.isArray(content)) return [];
    const blocks = content.map(rec);
    const out: StreamChunk[] = [];
    const results = blocks.filter((b) => b.type === 'tool_result');
    for (const b of results) out.push(...this.toolResult(b, rec(entry.toolUseResult)));
    if (results.length > 0) {
      // "[Request interrupted by user for tool use]" rides along: the turn was stopped.
      if (blocks.some((b) => b.type === 'text' && INTERRUPTED.test(str(b.text) ?? ''))) {
        out.push(...this.interrupted());
      }
      return out;
    }
    const text = blocks
      .filter((b) => b.type === 'text')
      .map((b) => str(b.text) ?? '')
      .join('\n')
      .trim();
    if (INTERRUPTED.test(text)) return this.interrupted();
    const images = blocks.filter((b) => b.type === 'image').flatMap((b) => imageOf(b) ?? []);
    const prompt = unwrapPastes(text);
    if (!prompt && images.length === 0) return [];
    return this.acp.beginTurn(prompt, images);
  }

  /**
   * `<task-notification>`'s summary as a notice (a failed or killed task as a
   * warning). One with a status ends its task - unless the agent it names
   * still runs background work of its own; a Monitor's event has no status.
   */
  private taskNotice(text: string): StreamChunk[] {
    const id = (tagged(text, 'task-id') ?? '').trim();
    const status = (tagged(text, 'status') ?? '').trim().toLowerCase();
    if (id && status && !STILL_RUNNING.test(tagged(text, 'note') ?? '')) this.background.end(id);
    const out = this.backgroundChunks();
    const summary = plain(tagged(text, 'summary') ?? '').trim();
    if (!summary) return out;
    out.push(
      this.acp.custom('double0.notice', {
        severity: status === 'completed' ? 'info' : 'warning',
        title: summary.length > 300 ? `${summary.slice(0, 300)}…` : summary,
        description: null,
      }),
    );
    return out;
  }

  private userText(text: string): StreamChunk[] {
    if (INTERRUPTED.test(text)) return this.interrupted();
    if (text.startsWith('<local-command-caveat>')) return [];
    const command = tagged(text, 'command-name');
    if (command !== null) {
      const args = (tagged(text, 'command-args') ?? '').trim();
      return this.acp.beginTurn(args ? `${command} ${args}` : command);
    }
    const stdout = tagged(text, 'local-command-stdout');
    if (stdout !== null) return this.localOutput(stdout);
    const bash = tagged(text, 'bash-input');
    if (bash !== null) return this.acp.beginTurn(`! ${bash}`);
    const bashOut = tagged(text, 'bash-stdout');
    if (bashOut !== null) {
      const err = tagged(text, 'bash-stderr') ?? '';
      return this.localOutput([bashOut, err].filter((s) => s.trim()).join('\n'), true);
    }
    const prompt = unwrapPastes(text);
    return prompt ? this.acp.beginTurn(prompt) : [];
  }

  /** A local command's output (a slash command, `!` bash): shown as the answer, the turn done. */
  private localOutput(text: string, code = false): StreamChunk[] {
    const body = plain(text);
    const out: StreamChunk[] = [];
    if (body) {
      out.push(
        ...this.acp.update({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: code ? `\`\`\`\n${body}\n\`\`\`` : body },
        }),
      );
    }
    if (this.acp.inTurn) out.push(...this.acp.endTurn('end_turn'));
    return out;
  }

  private assistant(entry: Block): StreamChunk[] {
    const content = rec(entry.message).content;
    if (!Array.isArray(content)) return [];
    const out: StreamChunk[] = [];
    for (const block of content.map(rec)) {
      switch (block.type) {
        case 'text': {
          const text = str(block.text) ?? '';
          if (text && text !== '(no content)') {
            out.push(
              ...this.acp.update({
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text },
              }),
            );
          }
          break;
        }
        case 'thinking': {
          const text = str(block.thinking) ?? '';
          if (text) {
            out.push(
              ...this.acp.update({
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text },
              }),
            );
          }
          break;
        }
        case 'tool_use': {
          const id = str(block.id);
          const name = str(block.name) ?? 'tool';
          if (!id) break;
          const input = rec(block.input);
          this.calls.set(id, { name, input, done: false });
          out.push(...this.acp.update(claudeToolCall(id, name, input, this.cwd)));
          if (name === 'TodoWrite') {
            const plan = planOf(input);
            if (plan) out.push(...this.acp.update(plan));
          }
          break;
        }
        default:
          break;
      }
    }
    return out;
  }

  private toolResult(block: Block, result: Block): StreamChunk[] {
    const id = str(block.tool_use_id);
    if (!id) return [];
    const call = this.calls.get(id);
    if (call) call.done = true;
    const text = resultText(block.content);
    const failed = block.is_error === true;
    const content: ToolCallContent[] = [];
    const diff = call && !failed ? editDiff(call.name, call.input, result) : null;
    if (diff) content.push(diff);
    else if (call && !failed) {
      // Keep the input's own diff (the update replaces the whole content list).
      const initial = claudeToolCall(id, call.name, call.input, this.cwd).content;
      if (initial) content.push(...initial);
    }
    if (text) content.push({ type: 'content', content: { type: 'text', text } });
    const out = this.acp.update({
      sessionUpdate: 'tool_call_update',
      toolCallId: id,
      status: failed ? 'failed' : 'completed',
      content,
    });
    if (call && !failed) {
      this.noteBackground(call.name, call.input, id, result, text);
      out.push(...this.backgroundChunks());
    }
    // Prune finished calls (a long session must not grow this forever).
    if (this.calls.size > 500) {
      for (const [key, c] of this.calls) {
        if (this.calls.size <= 500) break;
        if (c.done) this.calls.delete(key);
      }
    }
    return out;
  }

  private system(entry: Block): StreamChunk[] {
    switch (entry.subtype) {
      case 'turn_duration':
        return this.acp.inTurn ? this.acp.endTurn('end_turn') : [];
      case 'compact_boundary':
        return [
          this.acp.custom('double0.notice', {
            severity: 'info',
            title: 'Conversation compacted',
            description: null,
          }),
        ];
      case 'local_command': {
        const text = str(entry.content) ?? '';
        const command = tagged(text, 'command-name');
        if (command !== null) {
          const args = (tagged(text, 'command-args') ?? '').trim();
          return this.acp.beginTurn(args ? `${command} ${args}` : command);
        }
        const stdout = tagged(text, 'local-command-stdout') ?? tagged(text, 'local-command-stderr');
        return stdout !== null ? this.localOutput(stdout) : [];
      }
      default:
        return [];
    }
  }

  /** The user stopped the turn (Esc). */
  private interrupted(): StreamChunk[] {
    return this.acp.inTurn ? this.acp.endTurn('cancelled') : [];
  }
}

/**
 * A transcript moved to another folder or machine (session handover): every entry's top-level `cwd`
 * becomes `cwd`, nothing else changes - other absolute paths inside an entry
 * (tool inputs, results) stay as they were, a line that is not a JSON object
 * (blank, torn, a format we do not know) is kept byte for byte, and so is the
 * trailing newline. The CLI (2.1.316) resumes a copy whose
 * `cwd` still names the old folder too; the rewrite keeps the lines the CLI
 * appends and the ones it reads in agreement.
 */
export function rewriteTranscriptCwd(text: string, cwd: string): string {
  return text
    .split('\n')
    .map((line) => {
      if (!line.trim() || !line.includes('"cwd"')) return line;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        return line;
      }
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry) ||
        typeof (entry as { cwd?: unknown }).cwd !== 'string'
      ) {
        return line;
      }
      return JSON.stringify({ ...(entry as Record<string, unknown>), cwd });
    })
    .join('\n');
}
