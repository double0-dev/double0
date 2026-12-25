/**
 * Codex's own rollout file → the chat stream.
 * The `codex` a terminal tab runs writes its
 * conversation to `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<thread>.jsonl`;
 * this maps those lines onto ACP session updates and lets `AcpTranslator`
 * turn them into the same AG-UI chunks an ACP chat streams - the sibling of
 * `claude-transcript.ts`.
 *
 * The rollout is Codex's internal format, not a contract: everything is read
 * leniently and a line this does not know is skipped. Shapes read off the
 * 0.160.0 source (`protocol/src/models.rs`, `protocol.rs`, `items.rs`,
 * `rollout/src/policy.rs`). Every line is `{timestamp, ordinal?, type,
 * payload}`. A thread is written in one of two history modes
 * (`session_meta.history_mode`): `legacy` keeps the old `event_msg` kinds
 * (`user_message`, `agent_message`…), `paginated` - every new TUI thread -
 * drops them for `item_completed` items. What both modes keep, and so what
 * this reads:
 *
 * - `response_item`: the model's own items - `message` (assistant text; the
 *   user-role ones also carry injected context, so they are NOT read),
 *   `reasoning` (its summary), `function_call` + `function_call_output`
 *   (`exec_command`, `update_plan`, MCP tools…), `custom_tool_call` +
 *   output (`apply_patch`, the raw patch as input), `web_search_call`.
 * - The user's prompt: `event_msg` `user_message` (legacy) or `item_completed`
 *   `UserMessage` (paginated) - only what the user typed. A second prompt in
 *   one turn is a steer (Enter while Codex works).
 * - `event_msg` `task_complete` / `turn_aborted`: the turn ended / was
 *   stopped. `token_count`: context use. `thread_rolled_back`: turns undone
 *   in the terminal. `item_completed` `Plan`: Plan mode's proposed plan.
 * - `turn_context`: the model. `compacted`: the context was compacted.
 * - Background work (read off the 0.165.0 source, `rollout/src/policy.rs`
 *   decides what is written; never seen live): an `exec_command` whose
 *   output says `Process running with session ID N` runs on, until an
 *   `item_completed` `CommandExecution` with the call's id (the exit watcher
 *   writes it whenever the process ends, after the turn too - paginated mode
 *   only) or a `write_stdin` to that session that reads `Process exited`. A
 *   subagent starts with `spawn_agent` (its output names `agent_id` - v1 - or
 *   `task_name` - v2) or a `SubAgentActivity` `started`, and ends with a
 *   `SubAgentActivity` `completed` / `interrupted`, a final status in a
 *   `<subagent_notification>` (v1, a user-role message), `wait_agent` or a
 *   `CollabAgentToolCall`'s `agents_states`, `close_agent`, or its
 *   FINAL_ANSWER mail (`agent_message`, v2).
 *
 * Pure: no I/O, ids from the injected generator.
 */
import type { SessionUpdate, ToolCallContent, ToolKind } from '@agentclientprotocol/sdk/unstable';
import type { StreamChunk } from '@tanstack/ai';
import { isAbsolutePath, relativeWithin } from '../../../src/main/path-within';
import { AcpTranslator, type ChatImage } from './acp-translate';
import { BackgroundTasks } from './background-tasks';

export type CodexRolloutOptions = {
  threadId: string;
  genId: () => string;
  /** The conversation's folder: tool titles show paths relative to it. Unset = the session's own cwd. */
  cwd?: string;
  now?: () => number;
};

/** A pasted image past this (base64 length) is left out of the chat stream. */
const MAX_IMAGE_DATA = 5 * 1024 * 1024;
/** Tool calls remembered for their results and permission matching. */
const MAX_CALLS = 500;
const TITLE_MAX = 200;

type Block = Record<string, unknown>;

function rec(value: unknown): Block {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Block)
    : {};
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function clip(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX)}…` : line;
}

/** A function call's `arguments`: a JSON string, read leniently. */
function argsOf(raw: unknown): Block {
  if (typeof raw !== 'string') return rec(raw);
  try {
    return rec(JSON.parse(raw));
  } catch {
    return {};
  }
}

/** `data:image/png;base64,…` → an image the chat can show. */
function imageOfUrl(url: string | null): ChatImage | null {
  const m = url ? /^data:(image\/[a-z+.-]+);base64,(.+)$/i.exec(url) : null;
  if (!m || m[2].length > MAX_IMAGE_DATA) return null;
  return { mimeType: m[1].toLowerCase(), data: m[2] };
}

/** One file of an `apply_patch`, with a diff per changed hunk. */
export type PatchFile = {
  path: string;
  kind: 'add' | 'delete' | 'update';
  movePath: string | null;
  hunks: Array<{ oldText: string; newText: string }>;
};

/**
 * The files an `apply_patch` input touches (`*** Begin Patch` … `*** End
 * Patch`, Codex's own grammar - `core/assets/tools/apply_patch.lark`). An
 * update's `@@` chunks become separate hunks: old = context + removed lines,
 * new = context + added lines. Lenient: a malformed patch yields what parsed.
 */
export function parsePatch(text: string): PatchFile[] {
  const files: PatchFile[] = [];
  let file: PatchFile | null = null;
  let oldLines: string[] = [];
  let newLines: string[] = [];
  const flush = () => {
    if (file && (oldLines.length > 0 || newLines.length > 0)) {
      file.hunks.push({ oldText: oldLines.join('\n'), newText: newLines.join('\n') });
    }
    oldLines = [];
    newLines = [];
  };
  const start = (kind: PatchFile['kind'], path: string) => {
    flush();
    file = { path: path.trim(), kind, movePath: null, hunks: [] };
    files.push(file);
  };
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (line.startsWith('*** Add File: ')) start('add', line.slice(14));
    else if (line.startsWith('*** Delete File: ')) start('delete', line.slice(17));
    else if (line.startsWith('*** Update File: ')) start('update', line.slice(17));
    else if (line.startsWith('*** Move to: ')) {
      if (file) (file as PatchFile).movePath = line.slice(13).trim();
    } else if (line.startsWith('***')) {
      // Begin / End Patch, End of File, Environment ID.
      continue;
    } else if (line === '@@' || line.startsWith('@@ ')) {
      flush();
    } else if (!file) {
      continue;
    } else if (line.startsWith('+')) {
      newLines.push(line.slice(1));
    } else if (line.startsWith('-')) {
      oldLines.push(line.slice(1));
    } else if (line.startsWith(' ')) {
      oldLines.push(line.slice(1));
      newLines.push(line.slice(1));
    }
  }
  flush();
  return files;
}

/**
 * How a Codex tool call shows: ACP kind, a headline title, the files it
 * touches and - for patches - the diffs, from the call alone. `name` is the
 * rollout's tool name (`exec_command`, `apply_patch`…) or a permission
 * request's (`Bash`, `apply_patch`, `mcp__<server>__<tool>`).
 */
export function codexToolCall(
  id: string,
  name: string,
  input: Block,
  cwd: string,
): Extract<SessionUpdate, { sessionUpdate: 'tool_call' }> {
  const base = cwd.replace(/[\\/]+$/, '');
  // A Windows cwd (a drive or UNC path) joins with the separator it uses -
  // `\\server\share` too, not only `C:\x` (review, 2026-10-29).
  const sep = /^([A-Za-z]:|\\\\)/.test(base) && base.includes('\\') ? '\\' : '/';
  const abs = (path: string) => (isAbsolutePath(path) || !base ? path : `${base}${sep}${path}`);
  const rel = (path: string) => relativeWithin(path, base);
  let kind: ToolKind = 'other';
  let title: string;
  let content: ToolCallContent[] | undefined;
  let locations: Array<{ path: string }> | undefined;
  switch (name) {
    case 'exec_command':
    case 'shell_command':
    case 'Bash': {
      kind = 'execute';
      const cmd = str(input.cmd) ?? str(input.command);
      title = cmd ? clip(cmd) : 'Run a command';
      break;
    }
    case 'shell':
    case 'local_shell': {
      kind = 'execute';
      const argv = Array.isArray(input.command) ? input.command.map(String) : [];
      title = argv.length > 0 ? clip(argv.join(' ')) : 'Run a command';
      break;
    }
    case 'write_stdin':
      kind = 'execute';
      title = 'Write to a running command';
      break;
    case 'apply_patch': {
      kind = 'edit';
      const files = parsePatch(str(input.input) ?? str(input.command) ?? '');
      if (files.length === 1) {
        const f = files[0];
        const verb = f.kind === 'add' ? 'Create' : f.kind === 'delete' ? 'Delete' : 'Edit';
        title = `${verb} ${rel(abs(f.path))}`;
      } else {
        title = files.length > 1 ? `Edit ${files.length} files` : 'Edit files';
      }
      locations = files.map((f) => ({ path: abs(f.movePath ?? f.path) }));
      content = files.flatMap((f): ToolCallContent[] => {
        const path = abs(f.movePath ?? f.path);
        if (f.kind === 'add') {
          return [
            { type: 'diff' as const, path, oldText: null, newText: f.hunks[0]?.newText ?? '' },
          ];
        }
        if (f.kind === 'delete') return [];
        return f.hunks.map((h) => ({
          type: 'diff' as const,
          path,
          oldText: h.oldText,
          newText: h.newText,
        }));
      });
      break;
    }
    case 'update_plan':
      kind = 'think';
      title = 'Update the plan';
      break;
    case 'view_image': {
      kind = 'read';
      const path = str(input.path);
      title = path ? `View ${rel(abs(path))}` : 'View an image';
      if (path) locations = [{ path: abs(path) }];
      break;
    }
    case 'web_search': {
      kind = 'fetch';
      const query = str(input.query);
      title = query ? `Search the web: ${clip(query)}` : 'Search the web';
      break;
    }
    case 'request_user_input':
      title = 'Asks you a question (answer in the terminal)';
      break;
    case 'spawn_agent':
      kind = 'think';
      title = clip(str(input.message) ?? str(input.task_name) ?? 'Run an agent');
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
    ...(content && content.length > 0 ? { content } : {}),
    ...(locations && locations.length > 0 ? { locations } : {}),
  };
}

/** A tool output's text: a string, or the text of its content items. */
function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (!Array.isArray(output)) return str(rec(output).content) ?? '';
  return output
    .map((item) => {
      const b = rec(item);
      if (b.type === 'input_text' || b.type === 'output_text') return str(b.text) ?? '';
      if (b.type === 'input_image') return '[image]';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * A tool's output as the card shows it, and whether it failed. A command's
 * output carries a header (`Chunk ID`, `Wall time`, `Process exited with code
 * N`, `Output:`); an older JSON wrapper (`{"output", "metadata":{"exit_code"}}`)
 * is unwrapped. A non-zero exit or an aborted call is a failure.
 */
export function codexOutput(raw: unknown): { text: string; failed: boolean } {
  let text = outputText(raw);
  let exit: number | null = null;
  if (text.startsWith('{')) {
    try {
      const json = rec(JSON.parse(text));
      if (typeof json.output === 'string') {
        text = json.output;
        const code = rec(json.metadata).exit_code;
        if (typeof code === 'number') exit = code;
      }
    } catch {
      // Plain text that happens to start with a brace.
    }
  }
  const code = /^Process exited with code (-?\d+)$/m.exec(text);
  if (code) exit = Number(code[1]);
  const marker = text.indexOf('\nOutput:\n');
  if (/^(Chunk ID|Wall time|Command):/.test(text) && marker >= 0) {
    text = text.slice(marker + '\nOutput:\n'.length);
  }
  const aborted = /^aborted\b/.test(text.trim()) || /aborted by user/.test(text);
  return { text: text.replace(/\s+$/, ''), failed: (exit !== null && exit !== 0) || aborted };
}

type Call = { name: string; input: Block; done: boolean };

const PROPOSED_PLAN = /<proposed_plan>[\s\S]*?<\/proposed_plan>/g;

/** A unified exec process still running when its call returned. */
const RUNNING_SESSION = /^Process running with session ID (-?\d+)$/m;
const PROCESS_EXITED = /^Process exited with code -?\d+$/m;
const SUBAGENT_NOTIFICATION = /<subagent_notification>([\s\S]*?)<\/subagent_notification>/;
/** A v2 subagent's mail that ends its work. */
const FINAL_MAIL = /^Message Type: (FINAL_ANSWER|ERROR|ERRORED|FAILED)\b/im;
/** Ids remembered against a re-start: a command that ended before its output was written. */
const MAX_ENDED = 500;

/** A subagent's `AgentStatus` (snake_case, externally tagged) that means it stopped working. */
function agentStopped(status: unknown): boolean {
  if (typeof status === 'string') return status !== 'pending_init' && status !== 'running';
  return status !== null && typeof status === 'object';
}

function parseJson(text: string): Block {
  try {
    return rec(JSON.parse(text));
  } catch {
    return {};
  }
}

export class CodexRolloutTranslator {
  private readonly acp: AcpTranslator;
  private readonly genId: () => string;
  private cwd: string;
  /** Tool calls by call id: name + input, for the result and permission matching. */
  private readonly calls = new Map<string, Call>();
  /** Codex's turn is open (`task_started` seen, no end yet). */
  private codexTurn = false;
  /** The open Codex turn already showed its prompt: another one is a steer. */
  private prompted = false;
  private model: string | null = null;
  private usageKey = '';
  /**
   * The last thing shown in the turn was assistant text: the next message's
   * text would run on in the same part (a commentary message, then the final
   * answer), so it starts with a paragraph break.
   */
  private afterText = false;

  constructor(opts: CodexRolloutOptions) {
    this.acp = new AcpTranslator({ threadId: opts.threadId, genId: opts.genId, now: opts.now });
    this.genId = opts.genId;
    this.cwd = opts.cwd ?? '';
  }

  get inTurn(): boolean {
    return this.acp.inTurn;
  }

  /** What Codex runs in the background (background-tasks.ts). */
  private readonly background = new BackgroundTasks();
  /** A running process's unified exec session id → its `exec_command` call id. */
  private readonly sessions = new Map<string, string>();
  /** Commands and agents already over: their late start is not news. */
  private readonly ended = new Set<string>();

  /** Codex exited: its background work went with it. */
  agentExited(): void {
    this.background.clear();
    this.background.changed();
    this.sessions.clear();
  }

  /** `double0.background` with the whole list, when it changed. */
  private backgroundChunks(): StreamChunk[] {
    const tasks = this.background.changed();
    return tasks ? [this.acp.custom('double0.background', { tasks })] : [];
  }

  private startBackground(id: string, kind: 'shell' | 'agent', title: string): void {
    // A command that exited before its output was written stays over; an
    // agent can be woken again (resume_agent, a v2 follow-up).
    if (kind === 'shell' && this.ended.has(id)) return;
    this.background.start(id, kind, title);
  }

  private endBackground(id: string): void {
    this.background.end(id);
    this.ended.add(id);
    if (this.ended.size > MAX_ENDED) this.ended.delete(this.ended.values().next().value as string);
    for (const [session, callId] of this.sessions) {
      if (callId === id) this.sessions.delete(session);
    }
  }

  /** Subagent titles by agent id / path, for one woken again. */
  private readonly agentTitles = new Map<string, string>();

  /** A subagent's title: its spawn call's, else the one it had, else its path. */
  private agentTitle(agent: string, spawnCallId: string | null): string {
    const call = spawnCallId ? this.calls.get(spawnCallId) : undefined;
    const title =
      call?.name === 'spawn_agent'
        ? codexToolCall(spawnCallId ?? '', call.name, call.input, this.cwd).title
        : (this.agentTitles.get(agent) ?? agent);
    this.agentTitles.set(agent, title);
    if (this.agentTitles.size > MAX_ENDED) {
      this.agentTitles.delete(this.agentTitles.keys().next().value as string);
    }
    return title;
  }

  /** A tool output that started, polled or stopped background work. */
  private noteBackground(id: string, call: Call, raw: string): void {
    switch (call.name) {
      case 'exec_command': {
        const session = RUNNING_SESSION.exec(raw)?.[1];
        if (!session) return;
        this.sessions.set(session, id);
        this.startBackground(id, 'shell', codexToolCall(id, call.name, call.input, this.cwd).title);
        return;
      }
      case 'write_stdin': {
        const session = call.input.session_id;
        const callId = this.sessions.get(String(session));
        if (callId && PROCESS_EXITED.test(raw) && !RUNNING_SESSION.test(raw)) {
          this.endBackground(callId);
        }
        return;
      }
      case 'spawn_agent': {
        const out = parseJson(raw.trim());
        const agent = str(out.agent_id) ?? str(out.task_name);
        if (agent) this.startBackground(agent, 'agent', this.agentTitle(agent, id));
        return;
      }
      case 'resume_agent': {
        const agent = str(call.input.id);
        if (agent) this.startBackground(agent, 'agent', this.agentTitle(agent, null));
        return;
      }
      case 'close_agent': {
        const target = str(call.input.target);
        if (target) this.endBackground(target);
        return;
      }
      case 'wait_agent':
      case 'wait': {
        for (const [agent, status] of Object.entries(rec(parseJson(raw.trim()).status))) {
          if (agentStopped(status)) this.endBackground(agent);
        }
        return;
      }
      default:
        return;
    }
  }

  /** A v1 subagent's final status, told to Codex as a user-role message. */
  private subagentNotification(item: Block): StreamChunk[] {
    const content = Array.isArray(item.content) ? item.content.map(rec) : [];
    for (const c of content) {
      const m = SUBAGENT_NOTIFICATION.exec(str(c.text) ?? '');
      if (!m) continue;
      const note = parseJson(m[1].trim());
      const agent = str(note.agent_path);
      if (agent && agentStopped(note.status)) this.endBackground(agent);
    }
    return this.backgroundChunks();
  }

  /** A subagent's activity (`SubAgentActivity` item, or the legacy `sub_agent_activity` event). */
  private subagentActivity(activity: Block): StreamChunk[] {
    const agent = str(activity.agent_path) ?? str(activity.agent_thread_id);
    if (!agent) return [];
    if (activity.kind === 'started' || activity.kind === 'interacted') {
      // `started` names the spawn call (its id); `interacted` some other call.
      if (!this.background.has(agent)) {
        this.startBackground(agent, 'agent', this.agentTitle(agent, str(activity.id)));
      }
    } else if (activity.kind === 'completed' || activity.kind === 'interrupted') {
      this.endBackground(agent);
    }
    return this.backgroundChunks();
  }

  /** The conversation's folder, once a line named it ('' until then). */
  get folder(): string {
    return this.cwd;
  }

  custom(name: string, value: Record<string, unknown>): StreamChunk {
    return this.acp.custom(name, value);
  }

  closeTurn(): StreamChunk[] {
    this.codexTurn = false;
    this.prompted = false;
    return this.acp.closeRun();
  }

  /**
   * The open tool call a permission request is about. The request names no
   * call id: a command by its text (`Bash` + `command` ↔ `exec_command` +
   * `cmd`), a patch by its text, an MCP tool by its name - else the latest
   * open call of that kind.
   */
  pendingToolCall(name: string, input: unknown): string | null {
    const want = rec(input);
    const kinds =
      name === 'Bash'
        ? ['exec_command', 'shell_command', 'shell', 'local_shell']
        : name === 'apply_patch'
          ? ['apply_patch']
          : [name];
    const text = str(want.command);
    let found: string | null = null;
    let byKind: string | null = null;
    for (const [id, call] of this.calls) {
      if (call.done || !kinds.includes(call.name)) continue;
      byKind = id;
      const own =
        call.name === 'apply_patch' ? str(call.input.input) : (str(call.input.cmd) ?? null);
      if (text !== null && own === text) found = id;
      else if (text === null && JSON.stringify(call.input) === JSON.stringify(want)) found = id;
    }
    return found ?? byKind;
  }

  /** A card for a request the rollout does not show (yet). */
  requestToolCall(id: string, name: string, input: Block) {
    return codexToolCall(id, name, input, this.cwd);
  }

  /** Translate one rollout line (already parsed). */
  feed(raw: unknown): StreamChunk[] {
    const line = rec(raw);
    const payload = rec(line.payload);
    switch (line.type) {
      case 'session_meta':
        if (!this.cwd && typeof payload.cwd === 'string') this.cwd = payload.cwd;
        return [];
      case 'turn_context':
        return this.turnContext(payload);
      case 'response_item':
        return this.responseItem(payload);
      case 'event_msg':
        return this.event(payload);
      case 'compacted':
        return [this.notice('Conversation compacted')];
      default:
        return [];
    }
  }

  // --- lines -----------------------------------------------------------------

  private notice(title: string, description: string | null = null): StreamChunk {
    return this.acp.custom('double0.notice', { severity: 'info', title, description });
  }

  private turnContext(payload: Block): StreamChunk[] {
    if (!this.cwd && typeof payload.cwd === 'string') this.cwd = payload.cwd;
    const model = str(payload.model);
    if (!model || model === this.model) return [];
    this.model = model;
    return [
      this.acp.custom('double0.agent', {
        name: 'Codex',
        title: 'Codex',
        version: model,
        images: true,
      }),
    ];
  }

  private event(payload: Block): StreamChunk[] {
    switch (payload.type) {
      case 'task_started':
      case 'turn_started':
        this.codexTurn = true;
        this.prompted = false;
        return [];
      case 'user_message':
        return this.prompt(
          str(payload.message) ?? '',
          (Array.isArray(payload.images) ? payload.images : []).flatMap(
            (u) => imageOfUrl(str(u)) ?? [],
          ),
        );
      case 'item_completed':
        return this.item(rec(payload.item));
      case 'sub_agent_activity':
        return this.subagentActivity(payload);
      case 'task_complete':
      case 'turn_complete': {
        this.codexTurn = false;
        this.prompted = false;
        const error = str(rec(payload.error).message);
        if (error) return this.acp.failTurn(error);
        return this.acp.inTurn ? this.acp.endTurn('end_turn') : [];
      }
      case 'turn_aborted':
        this.codexTurn = false;
        this.prompted = false;
        return this.acp.inTurn ? this.acp.endTurn('cancelled') : [];
      case 'token_count':
        return this.usage(rec(payload.info));
      case 'thread_rolled_back': {
        const n = Number(payload.num_turns);
        return [
          this.notice(
            'Turns undone in the terminal',
            Number.isFinite(n) && n > 0
              ? `Codex went back ${n} turn${n === 1 ? '' : 's'}; the chat above still shows them.`
              : null,
          ),
        ];
      }
      default:
        return [];
    }
  }

  private item(item: Block): StreamChunk[] {
    switch (item.type) {
      case 'UserMessage': {
        const content = Array.isArray(item.content) ? item.content.map(rec) : [];
        const text = content
          .filter((c) => c.type === 'text')
          .map((c) => str(c.text) ?? '')
          .join('\n');
        const images = content
          .filter((c) => c.type === 'image')
          .flatMap((c) => imageOfUrl(str(c.image_url)) ?? []);
        return this.prompt(text, images);
      }
      case 'Plan': {
        const text = str(item.text)?.trim();
        return text ? this.text(`**Proposed plan**\n\n${text}`) : [];
      }
      case 'CommandExecution': {
        // A command's end - a background one's comes whenever it exits.
        const id = str(item.id);
        if (!id) return [];
        this.endBackground(id);
        return this.backgroundChunks();
      }
      case 'SubAgentActivity':
        return this.subagentActivity(item);
      case 'CollabAgentToolCall':
        for (const [agent, status] of Object.entries(rec(item.agents_states))) {
          if (agentStopped(status)) this.endBackground(agent);
        }
        return this.backgroundChunks();
      default:
        // Everything else also arrives as its response_item - read from there.
        return [];
    }
  }

  /** What the user typed: a new turn, or a steer into the one running. */
  private prompt(text: string, images: ChatImage[]): StreamChunk[] {
    const body = text.trim();
    if (!body && images.length === 0) return [];
    const steer = this.codexTurn && this.prompted && this.acp.inTurn;
    this.prompted = true;
    this.afterText = false;
    return steer ? this.acp.interject(body) : this.acp.beginTurn(body, images);
  }

  private usage(info: Block): StreamChunk[] {
    const size = Number(info.model_context_window);
    const used = Number(rec(info.last_token_usage).total_tokens);
    if (!Number.isFinite(size) || size <= 0 || !Number.isFinite(used)) return [];
    const key = `${used}/${size}`;
    if (key === this.usageKey) return [];
    this.usageKey = key;
    return [this.acp.custom('double0.usage', { used, size, cost: null })];
  }

  private responseItem(item: Block): StreamChunk[] {
    switch (item.type) {
      case 'message':
        if (item.role === 'user') return this.subagentNotification(item);
        return item.role === 'assistant' ? this.assistantText(item) : [];
      case 'agent_message': {
        // A v2 subagent's mail to Codex: its final answer ends its work.
        const author = str(item.author);
        const content = Array.isArray(item.content) ? item.content.map(rec) : [];
        if (author && content.some((c) => FINAL_MAIL.test(str(c.text) ?? ''))) {
          this.endBackground(author);
        }
        return this.backgroundChunks();
      }
      case 'reasoning': {
        const summary = Array.isArray(item.summary) ? item.summary.map(rec) : [];
        const text = summary
          .map((s) => str(s.text) ?? '')
          .filter(Boolean)
          .join('\n\n');
        if (!text) return [];
        this.afterText = false;
        return this.acp.update({
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text },
        });
      }
      case 'function_call': {
        const id = str(item.call_id);
        const name = str(item.name);
        if (!id || !name) return [];
        const namespace = str(item.namespace);
        const full = namespace && namespace.startsWith('mcp__') ? `${namespace}__${name}` : name;
        return this.toolCall(id, full, argsOf(item.arguments));
      }
      case 'custom_tool_call': {
        const id = str(item.call_id);
        const name = str(item.name);
        if (!id || !name) return [];
        return this.toolCall(id, name, { input: str(item.input) ?? '' });
      }
      case 'local_shell_call': {
        const id = str(item.call_id) ?? str(item.id);
        if (!id) return [];
        return this.toolCall(id, 'local_shell', rec(rec(item.action)));
      }
      case 'function_call_output':
      case 'custom_tool_call_output': {
        const id = str(item.call_id);
        return id ? this.toolResult(id, item.output) : [];
      }
      case 'web_search_call': {
        const action = rec(item.action);
        const query =
          str(action.query) ??
          (Array.isArray(action.queries) ? action.queries.map(String).join(', ') : null) ??
          str(action.url);
        // A search is done when it is written; it carries no call id.
        const id = str(item.id) ?? `web-${this.genId()}`;
        const out = this.toolCall(id, 'web_search', query ? { query } : {});
        out.push(...this.toolResult(id, ''));
        return out;
      }
      default:
        return [];
    }
  }

  /** Assistant text, set apart from text shown right before it. */
  private text(text: string): StreamChunk[] {
    const body = this.afterText ? `\n\n${text}` : text;
    this.afterText = true;
    return this.acp.update({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: body },
    });
  }

  private assistantText(item: Block): StreamChunk[] {
    const content = Array.isArray(item.content) ? item.content.map(rec) : [];
    const text = content
      .filter((c) => c.type === 'output_text')
      .map((c) => str(c.text) ?? '')
      .join('')
      // Plan mode's plan shows from its own item, once.
      .replace(PROPOSED_PLAN, '')
      .trim();
    return text ? this.text(text) : [];
  }

  private toolCall(id: string, name: string, input: Block): StreamChunk[] {
    if (this.calls.has(id)) return [];
    this.afterText = false;
    this.calls.set(id, { name, input, done: false });
    this.prune();
    const out = this.acp.update(codexToolCall(id, name, input, this.cwd));
    if (name === 'update_plan' && Array.isArray(input.plan)) {
      const entries = input.plan.map(rec).flatMap((p) => {
        const step = str(p.step);
        if (!step) return [];
        const status: 'pending' | 'in_progress' | 'completed' =
          p.status === 'completed' || p.status === 'in_progress' ? p.status : 'pending';
        return [{ content: step, status, priority: 'medium' as const }];
      });
      out.push(...this.acp.update({ sessionUpdate: 'plan', entries }));
    }
    return out;
  }

  private toolResult(id: string, output: unknown): StreamChunk[] {
    const call = this.calls.get(id);
    if (call) call.done = true;
    const { text, failed } = codexOutput(output);
    const content: ToolCallContent[] = [];
    if (call && !failed) {
      // Keep the call's own diff (the update replaces the whole content list).
      const initial = codexToolCall(id, call.name, call.input, this.cwd).content;
      if (initial) content.push(...initial);
    }
    if (text) content.push({ type: 'content', content: { type: 'text', text } });
    const out = this.acp.update({
      sessionUpdate: 'tool_call_update',
      toolCallId: id,
      status: failed ? 'failed' : 'completed',
      content,
    });
    if (call) {
      this.noteBackground(id, call, outputText(output));
      out.push(...this.backgroundChunks());
    }
    return out;
  }

  private prune(): void {
    if (this.calls.size <= MAX_CALLS) return;
    for (const [key, c] of this.calls) {
      if (this.calls.size <= MAX_CALLS) break;
      if (c.done) this.calls.delete(key);
    }
  }
}
