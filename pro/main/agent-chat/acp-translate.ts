/**
 * ACP session updates → AG-UI chunks.
 *
 * AG-UI is the event vocabulary TanStack AI's `StreamProcessor` turns into
 * `UIMessage`s, so a chat view gets messages with ordered text / thinking /
 * tool-call parts for free. What AG-UI has no slot for (full tool-call detail
 * with diffs and locations, plans, modes, slash commands, usage, permission
 * requests) travels as `CUSTOM` chunks named `double0.*`, reduced by
 * `chat-state.ts`.
 *
 * Why not `@tanstack/ai-acp`'s translator: it opens a tool call only once and
 * drops `tool_call_update`s that carry the real arguments with no status (what
 * claude-agent-acp sends), in-progress diff content, locations, commands, modes
 * and usage (spike 2026-10-04). This one emits the AG-UI tool call as soon as
 * the agent reports it and keeps every later detail in `double0.tool`.
 *
 * One turn = one AG-UI run = one user message + one assistant message (every
 * text / reasoning / tool part of the turn lands in that message, in order).
 * Pure: no I/O, ids from the injected generator - tested in isolation.
 */
import type {
  ContentBlock,
  SessionUpdate,
  StopReason,
  ToolCall,
  ToolCallContent,
  ToolCallUpdate,
  Usage,
} from '@agentclientprotocol/sdk/unstable';
import type { StreamChunk } from '@tanstack/ai';
import type { ChatImage } from '../../daemon/chat-host-api';

/** Full detail of one tool call, as merged from `tool_call` + every `tool_call_update`. */
export type ChatToolDetail = {
  toolCallId: string;
  title?: string;
  name?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: ToolCallContent[];
  locations?: Array<{ path: string; line?: number | null }>;
};

/** How many tool calls the translator remembers for late updates. */
const MAX_TRACKED_TOOLS = 500;

/** An image the user attached to a prompt (base64, as ACP's image block carries it). */
// Core vocabulary.
export type { ChatImage } from '../../daemon/chat-host-api';

export type TranslatorOptions = {
  threadId: string;
  genId: () => string;
  now?: () => number;
};

/** AG-UI's finish reasons, from ACP's stop reasons. */
function finishReasonOf(stop: StopReason): string {
  switch (stop) {
    case 'max_tokens':
      return 'length';
    case 'refusal':
      return 'content_filter';
    default:
      return 'stop';
  }
}

/** Plain text of a tool call's output: rawOutput when the agent sent one, else its text content. */
export function toolOutputText(detail: ChatToolDetail): string {
  if (detail.rawOutput !== undefined && detail.rawOutput !== null) {
    return typeof detail.rawOutput === 'string'
      ? detail.rawOutput
      : JSON.stringify(detail.rawOutput);
  }
  const text = (detail.content ?? [])
    .map((c) => (c.type === 'content' && c.content.type === 'text' ? c.content.text : ''))
    .join('');
  return text;
}

/** What the AG-UI tool-call part carries as its arguments: the real input, else the title. */
function toolArgs(detail: ChatToolDetail): Record<string, unknown> {
  const raw = detail.rawInput;
  if (raw !== undefined && raw !== null) {
    return typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : { input: raw };
  }
  return detail.title ? { title: detail.title } : {};
}

/** Tool output past this is cut (a `cat` of a huge file must not become a huge chunk). */
export const MAX_TOOL_TEXT = 256 * 1024;
/** A diff side past this is dropped - the card says so; the file is on disk. */
export const MAX_DIFF_TEXT = 512 * 1024;

function capText(text: string, max: number): string {
  return text.length > max
    ? `${text.slice(0, max)}\n… (${text.length - max} more characters)`
    : text;
}

/**
 * Keep every chunk a sane size: the stream crosses the daemon socket, whose
 * frames are capped (daemon/protocol.ts › MAX_FRAME_BYTES), and lands in the
 * log every window replays.
 */
function capContent(content: ToolCallContent[]): ToolCallContent[] {
  return content.map((c) => {
    if (c.type === 'content' && c.content.type === 'text') {
      return { ...c, content: { ...c.content, text: capText(c.content.text, MAX_TOOL_TEXT) } };
    }
    if (
      c.type === 'diff' &&
      (c.newText.length > MAX_DIFF_TEXT || (c.oldText ?? '').length > MAX_DIFF_TEXT)
    ) {
      return {
        ...c,
        oldText: '',
        newText: '',
        _meta: { ...(c._meta ?? {}), double0Truncated: true },
      };
    }
    return c;
  });
}

function capRaw(value: unknown): unknown {
  if (typeof value === 'string') return capText(value, MAX_TOOL_TEXT);
  if (value === undefined || value === null) return value;
  const json = JSON.stringify(value);
  return json && json.length > MAX_TOOL_TEXT ? capText(json, MAX_TOOL_TEXT) : value;
}

/**
 * What `double0.tool` carries: the tool-call id plus only the fields that
 * changed (`chat-state.ts` merges them). An agent streaming a command's output
 * re-sends the whole output with every update - emitting the full detail each
 * time made the log grow with the square of the output; an unchanged field is
 * not repeated.
 */
export function toolPatch(
  prev: ChatToolDetail | undefined,
  next: ChatToolDetail,
): Record<string, unknown> {
  const out: Record<string, unknown> = { toolCallId: next.toolCallId };
  for (const key of Object.keys(next) as Array<keyof ChatToolDetail>) {
    if (key === 'toolCallId') continue;
    const a = prev?.[key];
    const b = next[key];
    if (a === b) continue;
    if (typeof b === 'object' && b !== null && JSON.stringify(a) === JSON.stringify(b)) continue;
    out[key] = b;
  }
  return out;
}

function mergeTool(prev: ChatToolDetail | undefined, u: ToolCall | ToolCallUpdate): ChatToolDetail {
  const next: ChatToolDetail = { ...(prev ?? { toolCallId: u.toolCallId }) };
  if (u.title != null) next.title = u.title;
  if (u.name != null) next.name = u.name;
  if (u.kind != null) next.kind = u.kind;
  if (u.status != null) next.status = u.status;
  if (u.rawInput !== undefined) next.rawInput = capRaw(u.rawInput);
  if (u.rawOutput !== undefined) next.rawOutput = capRaw(u.rawOutput);
  if (u.content != null) next.content = capContent(u.content);
  if (u.locations != null) {
    next.locations = u.locations.map((l) => ({ path: l.path, line: l.line ?? null }));
  }
  return next;
}

/**
 * Stateful translator for one chat session. Feed it turn boundaries and ACP
 * updates; every call returns the chunks to append to the session's stream.
 */
export class AcpTranslator {
  private readonly threadId: string;
  private readonly genId: () => string;
  private readonly now: () => number;
  /** The open run (turn), if any. */
  private runId: string | null = null;
  /** The turn's assistant message id (all of a turn's parts land in it). */
  private assistantId: string | null = null;
  /** Which stream is open in the assistant message right now. */
  private open: 'text' | 'reasoning' | null = null;
  /** A user message being replayed by `session/load` (history), if one is open. */
  private replayUserId: string | null = null;
  private readonly tools = new Map<string, ChatToolDetail>();
  /** Tool calls started in AG-UI with no result yet. */
  private readonly unresolved = new Set<string>();
  /** Whether the open run already streamed agent output (a replayed user message then starts a new turn). */
  private assistantHasContent = false;
  /** Whether the run's assistant message exists in the stream yet. */
  private assistantOpened = false;

  constructor(opts: TranslatorOptions) {
    this.threadId = opts.threadId;
    this.genId = opts.genId;
    this.now = opts.now ?? Date.now;
  }

  get inTurn(): boolean {
    return this.runId !== null;
  }

  /**
   * Start a turn the user sent: the run and the user message. Pasted images
   * travel as `double0.attachments` keyed by the user message id (AG-UI's
   * user message is text only), so the view can show them with the prompt.
   */
  beginTurn(userText: string, images: ChatImage[] = []): StreamChunk[] {
    const out = this.endOpenRun();
    out.push(...this.startRun());
    const id = this.genId();
    out.push(...this.userMessage(id, userText));
    if (images.length > 0) out.push(this.custom('double0.attachments', { messageId: id, images }));
    return out;
  }

  /**
   * A message the user sent while the turn ran, taken in mid-turn (Claude's
   * queue absorbs it at the next step): it shows where it landed, and what the
   * agent does next goes into a new assistant message after it - the turn
   * (and its open tool calls) runs on.
   */
  interject(text: string, images: ChatImage[] = []): StreamChunk[] {
    if (this.runId === null) return this.beginTurn(text, images);
    const out = [...this.closeOpen(), ...this.closeReplayUser()];
    const id = this.genId();
    out.push(...this.userMessage(id, text));
    if (images.length > 0) out.push(this.custom('double0.attachments', { messageId: id, images }));
    this.assistantId = this.genId();
    this.assistantOpened = false;
    return out;
  }

  /** Translate one ACP `session/update`. */
  update(u: SessionUpdate): StreamChunk[] {
    switch (u.sessionUpdate) {
      case 'user_message_chunk':
        return this.replayUserChunk(u.content);
      case 'agent_message_chunk':
        return this.agentContent('text', u.content);
      case 'agent_thought_chunk':
        return this.agentContent('reasoning', u.content);
      case 'tool_call':
      case 'tool_call_update':
        return this.toolUpdate(u);
      case 'plan':
        return [this.custom('double0.plan', { entries: u.entries })];
      case 'available_commands_update':
        return [this.custom('double0.commands', { commands: u.availableCommands })];
      case 'current_mode_update':
        return [this.custom('double0.mode', { currentModeId: u.currentModeId })];
      case 'config_option_update':
        return [this.custom('double0.config', { configOptions: u.configOptions })];
      case 'usage_update':
        return [this.custom('double0.usage', { used: u.used, size: u.size, cost: u.cost ?? null })];
      case 'session_info_update':
        return u.title != null ? [this.custom('double0.info', { title: u.title })] : [];
      case 'notice':
        return [
          this.custom('double0.notice', {
            severity: u.severity,
            title: u.title,
            description: u.description ?? null,
          }),
        ];
      default:
        // Unstable / future update kinds (plan_update, subagent_update, ...):
        // nothing to show yet. Ignored rather than failing the stream.
        return [];
    }
  }

  /**
   * Close a run that no prompt owns: content the agent sent outside a turn
   * (a trailing chunk after the prompt answered, or a `session/load` history
   * replay) opened one, and nothing else would ever close it.
   */
  closeRun(): StreamChunk[] {
    return this.endOpenRun();
  }

  /** The prompt request returned: close the turn. */
  endTurn(stopReason: StopReason, usage?: Usage | null): StreamChunk[] {
    const out: StreamChunk[] = [];
    if (this.runId === null) out.push(...this.startRun());
    out.push(...this.closeOpen(), ...this.closeReplayUser(), ...this.resolveDangling());
    out.push(this.custom('double0.turn', { stopReason, usage: usage ?? null }));
    out.push({
      type: 'RUN_FINISHED',
      runId: this.runId!,
      threadId: this.threadId,
      finishReason: finishReasonOf(stopReason),
      timestamp: this.now(),
    } as StreamChunk);
    this.runId = null;
    this.assistantId = null;
    return out;
  }

  /**
   * The turn failed (the prompt request rejected, the agent died): the reason
   * as `double0.error`, the run closed with `RUN_FINISHED` (finish reason
   * null). Not `RUN_ERROR`: after one, TanStack's processor files the NEXT
   * user message as an assistant message (0.64, found 2026-10-04).
   */
  failTurn(message: string): StreamChunk[] {
    const out: StreamChunk[] = [];
    if (this.runId === null) out.push(...this.startRun());
    out.push(...this.closeOpen(), ...this.closeReplayUser(), ...this.resolveDangling());
    out.push(this.custom('double0.error', { message }));
    out.push({
      type: 'RUN_FINISHED',
      runId: this.runId!,
      threadId: this.threadId,
      finishReason: null,
      timestamp: this.now(),
    } as StreamChunk);
    this.runId = null;
    this.assistantId = null;
    return out;
  }

  /** A `double0.*` event outside any translation (agent info, permissions, exit). */
  custom(name: string, value: Record<string, unknown>): StreamChunk {
    return { type: 'CUSTOM', name, value, timestamp: this.now() } as StreamChunk;
  }

  // --- internals -------------------------------------------------------------

  private startRun(): StreamChunk[] {
    this.runId = this.genId();
    this.assistantId = this.genId();
    this.assistantHasContent = false;
    this.assistantOpened = false;
    return [
      {
        type: 'RUN_STARTED',
        runId: this.runId,
        threadId: this.threadId,
        timestamp: this.now(),
      } as StreamChunk,
    ];
  }

  /** History replay (`session/load`) streams outside any prompt: give it a run of its own. */
  private ensureRun(): StreamChunk[] {
    return this.runId === null ? this.startRun() : [];
  }

  /** A replay that moves on from one turn to the next closes the previous run. */
  private endOpenRun(): StreamChunk[] {
    if (this.runId === null) return [];
    const out = [...this.closeOpen(), ...this.closeReplayUser(), ...this.resolveDangling()];
    out.push({
      type: 'RUN_FINISHED',
      runId: this.runId,
      threadId: this.threadId,
      finishReason: 'stop',
      timestamp: this.now(),
    } as StreamChunk);
    this.runId = null;
    this.assistantId = null;
    return out;
  }

  private userMessage(id: string, text: string): StreamChunk[] {
    const t = this.now();
    return [
      { type: 'TEXT_MESSAGE_START', messageId: id, role: 'user', timestamp: t } as StreamChunk,
      { type: 'TEXT_MESSAGE_CONTENT', messageId: id, delta: text, timestamp: t } as StreamChunk,
      { type: 'TEXT_MESSAGE_END', messageId: id, timestamp: t } as StreamChunk,
    ];
  }

  private replayUserChunk(content: ContentBlock): StreamChunk[] {
    if (content.type !== 'text') return [];
    const out: StreamChunk[] = [];
    if (this.replayUserId === null) {
      // A user message in history starts a new turn: close the one before.
      if (this.runId !== null && this.assistantHasContent) out.push(...this.endOpenRun());
      out.push(...this.ensureRun());
      this.replayUserId = this.genId();
      out.push({
        type: 'TEXT_MESSAGE_START',
        messageId: this.replayUserId,
        role: 'user',
        timestamp: this.now(),
      } as StreamChunk);
    }
    out.push({
      type: 'TEXT_MESSAGE_CONTENT',
      messageId: this.replayUserId,
      delta: content.text,
      timestamp: this.now(),
    } as StreamChunk);
    return out;
  }

  private closeReplayUser(): StreamChunk[] {
    if (this.replayUserId === null) return [];
    const id = this.replayUserId;
    this.replayUserId = null;
    return [{ type: 'TEXT_MESSAGE_END', messageId: id, timestamp: this.now() } as StreamChunk];
  }

  /**
   * The turn's assistant message must exist before its first part: a turn that
   * opens with a tool call (no text yet) would otherwise land in the PREVIOUS
   * turn's message - TanStack's processor attaches a tool call to the last
   * assistant message it knows (found live, 2026-10-04).
   */
  private ensureAssistant(): StreamChunk[] {
    if (this.assistantOpened || this.assistantId === null) return [];
    this.assistantOpened = true;
    const t = this.now();
    return [
      {
        type: 'TEXT_MESSAGE_START',
        messageId: this.assistantId,
        role: 'assistant',
        timestamp: t,
      } as StreamChunk,
      { type: 'TEXT_MESSAGE_END', messageId: this.assistantId, timestamp: t } as StreamChunk,
    ];
  }

  private agentContent(stream: 'text' | 'reasoning', content: ContentBlock): StreamChunk[] {
    const out: StreamChunk[] = [
      ...this.ensureRun(),
      ...this.closeReplayUser(),
      ...this.ensureAssistant(),
    ];
    if (content.type !== 'text') {
      // Images / resources from the agent: kept for a later renderer, not dropped.
      out.push(this.custom('double0.content', { stream, content }));
      return out;
    }
    if (content.text === '') return out;
    this.assistantHasContent = true;
    const id = this.assistantId!;
    if (this.open !== stream) {
      out.push(...this.closeOpen());
      const t = this.now();
      if (stream === 'text') {
        out.push({
          type: 'TEXT_MESSAGE_START',
          messageId: id,
          role: 'assistant',
          timestamp: t,
        } as StreamChunk);
      } else {
        out.push(
          { type: 'REASONING_START', messageId: id, timestamp: t } as StreamChunk,
          {
            type: 'REASONING_MESSAGE_START',
            messageId: id,
            role: 'reasoning',
            timestamp: t,
          } as StreamChunk,
        );
      }
      this.open = stream;
    }
    out.push({
      type: stream === 'text' ? 'TEXT_MESSAGE_CONTENT' : 'REASONING_MESSAGE_CONTENT',
      messageId: id,
      delta: content.text,
      timestamp: this.now(),
    } as StreamChunk);
    return out;
  }

  private closeOpen(): StreamChunk[] {
    const id = this.assistantId;
    const was = this.open;
    this.open = null;
    if (id === null || was === null) return [];
    const t = this.now();
    if (was === 'text') {
      return [{ type: 'TEXT_MESSAGE_END', messageId: id, timestamp: t } as StreamChunk];
    }
    return [
      { type: 'REASONING_MESSAGE_END', messageId: id, timestamp: t } as StreamChunk,
      { type: 'REASONING_END', messageId: id, timestamp: t } as StreamChunk,
    ];
  }

  private toolUpdate(u: ToolCall | ToolCallUpdate): StreamChunk[] {
    const out: StreamChunk[] = [
      ...this.ensureRun(),
      ...this.closeReplayUser(),
      ...this.ensureAssistant(),
    ];
    const known = this.tools.has(u.toolCallId);
    const prev = this.tools.get(u.toolCallId);
    const detail = mergeTool(prev, u);
    this.tools.set(u.toolCallId, detail);
    // Late updates name recent calls; a long session must not grow this forever.
    if (this.tools.size > MAX_TRACKED_TOOLS) {
      for (const id of this.tools.keys()) {
        if (this.tools.size <= MAX_TRACKED_TOOLS) break;
        if (!this.unresolved.has(id)) this.tools.delete(id);
      }
    }
    this.assistantHasContent = true;
    if (!known) {
      out.push(...this.closeOpen());
      const name = detail.name ?? detail.kind ?? 'tool';
      const input = toolArgs(detail);
      const args = JSON.stringify(input);
      const t = this.now();
      out.push(
        {
          type: 'TOOL_CALL_START',
          toolCallId: u.toolCallId,
          toolCallName: name,
          toolName: name,
          parentMessageId: this.assistantId!,
          timestamp: t,
        } as StreamChunk,
        {
          type: 'TOOL_CALL_ARGS',
          toolCallId: u.toolCallId,
          delta: args,
          timestamp: t,
        } as StreamChunk,
        {
          type: 'TOOL_CALL_END',
          toolCallId: u.toolCallId,
          toolCallName: name,
          toolName: name,
          input,
          timestamp: t,
        } as StreamChunk,
      );
      this.unresolved.add(u.toolCallId);
    }
    out.push(this.custom('double0.tool', toolPatch(prev, detail)));
    if (
      (detail.status === 'completed' || detail.status === 'failed') &&
      this.unresolved.has(u.toolCallId)
    ) {
      out.push(this.toolResult(detail));
    }
    return out;
  }

  private toolResult(detail: ChatToolDetail): StreamChunk {
    this.unresolved.delete(detail.toolCallId);
    return {
      type: 'TOOL_CALL_RESULT',
      toolCallId: detail.toolCallId,
      messageId: this.genId(),
      content: toolOutputText(detail),
      ...(detail.status === 'failed' ? { state: 'output-error' } : {}),
      timestamp: this.now(),
    } as StreamChunk;
  }

  /** A turn that ends with tool calls still open (cancelled, crashed) closes them as interrupted. */
  private resolveDangling(): StreamChunk[] {
    const out: StreamChunk[] = [];
    for (const id of [...this.unresolved]) {
      const prev = this.tools.get(id) ?? { toolCallId: id };
      const detail: ChatToolDetail = { ...prev, status: prev.status ?? 'interrupted' };
      if (detail.status !== 'completed' && detail.status !== 'failed') {
        detail.status = 'interrupted';
      }
      this.tools.set(id, detail);
      out.push(this.custom('double0.tool', toolPatch(prev, detail)));
      out.push(this.toolResult(detail));
    }
    this.assistantHasContent = false;
    return out;
  }
}
