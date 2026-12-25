/**
 * What a chat session shows besides its messages:
 * tool-call detail, plan, modes, slash commands, config options, usage, open
 * permission requests and the session's live state - reduced from the same
 * AG-UI chunk stream TanStack's `StreamProcessor` turns into messages. The
 * `double0.*` CUSTOM events are produced by `acp-translate.ts` / `acp-chat.ts`.
 *
 * Pure and shared: main and the renderer both import it (type-only imports
 * here, nothing node- or DOM-specific).
 */
import type { StreamChunk } from '@tanstack/ai';
import type { ChatToolDetail } from './acp-translate';

export type ChatPermissionOption = { optionId: string; name: string; kind: string };

export type ChatScreenDialog = {
  title: string;
  lines: string[];
  choices: Array<{ id: string; label: string; selected: boolean }>;
  keys: Array<{ id: string; label: string }>;
};

function idLabels(raw: unknown): Array<{ id: string; label: string; selected: boolean }> {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((x) => {
    const r = (x ?? {}) as Record<string, unknown>;
    return typeof r.id === 'string' && typeof r.label === 'string'
      ? [{ id: r.id, label: r.label, selected: r.selected === true }]
      : [];
  });
}

export type ChatPermissionRequest = {
  requestId: string;
  toolCallId: string;
  title: string | null;
  options: ChatPermissionOption[];
};

/** A question the agent asks the user (Claude's AskUserQuestion), answered in the chat. */
export type ChatQuestionRequest = {
  requestId: string;
  toolCallId: string;
  questions: Array<{
    question: string;
    header: string | null;
    multiSelect: boolean;
    options: Array<{ label: string; description: string | null }>;
  }>;
};

export type ChatPlanEntry = { content: string; priority?: string; status: string };

export type ChatMode = { id: string; name: string; description?: string | null };

export type ChatCommand = { name: string; description: string };

/**
 * Work the agent left running past the tool call that started it (a
 * background agent, a backgrounded command, a monitor - background-tasks.ts):
 * the terminal shows it under the prompt ("Waiting for 1 background agent to
 * finish"), the chat above its input.
 */
export type ChatBackgroundKind = 'agent' | 'shell' | 'monitor' | 'task';
export type ChatBackgroundTask = { id: string; kind: ChatBackgroundKind; title: string };

const BACKGROUND_KINDS: readonly string[] = ['agent', 'shell', 'monitor', 'task'];

function backgroundTasks(raw: unknown): ChatBackgroundTask[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((x) => {
    const r = (x ?? {}) as Record<string, unknown>;
    return typeof r.id === 'string' &&
      typeof r.title === 'string' &&
      typeof r.kind === 'string' &&
      BACKGROUND_KINDS.includes(r.kind)
      ? [{ id: r.id, kind: r.kind as ChatBackgroundKind, title: r.title }]
      : [];
  });
}

/** A session config option (ACP `SessionConfigOption`): a select (model, effort) or a toggle. */
export type ChatConfigOption =
  | {
      type: 'select';
      id: string;
      name: string;
      description?: string | null;
      category?: string | null;
      currentValue: string;
      options:
        | Array<{ value: string; name: string; description?: string | null }>
        | Array<{
            group: string;
            name: string;
            options: Array<{ value: string; name: string; description?: string | null }>;
          }>;
    }
  | {
      type: 'boolean';
      id: string;
      name: string;
      description?: string | null;
      category?: string | null;
      currentValue: boolean;
    };

/**
 * - `starting`: the agent process is launching / initializing (npx may be downloading).
 * - `ready`: connected, no turn in flight.
 * - `running`: a turn is in flight.
 * - `needs-input`: a turn is blocked on a permission request.
 * - `error`: the agent could not start or crashed; `error` holds why.
 * - `stopped`: no agent process (never started in this app run, or exited).
 */
export type ChatLiveState = 'starting' | 'ready' | 'running' | 'needs-input' | 'error' | 'stopped';

export type ChatSideState = {
  state: ChatLiveState;
  agent: {
    name: string;
    title: string | null;
    version: string | null;
    /** Accepts pasted images (ACP `promptCapabilities.image`). */
    images: boolean;
  } | null;
  /** Images attached to a user prompt, by the user message id. */
  attachments: Record<string, Array<{ mimeType: string; data: string }>>;
  modes: { currentModeId: string; availableModes: ChatMode[] } | null;
  configOptions: ChatConfigOption[];
  commands: ChatCommand[];
  plan: ChatPlanEntry[];
  usage: { used: number; size: number; cost: { amount: number; currency: string } | null } | null;
  tools: Record<string, ChatToolDetail>;
  permissions: ChatPermissionRequest[];
  /** Prompts waiting in the agent's own queue (the terminal Claude's), oldest first. */
  queue: string[];
  /** What the agent runs in the background now, oldest first (a terminal chat's). */
  background: ChatBackgroundTask[];
  /** The conversation's folder (a terminal chat's): `@` mentions are relative to it. */
  cwd: string | null;
  /** Open questions to the user (the CLI chat's AskUserQuestion). */
  questions: ChatQuestionRequest[];
  /**
   * A dialog the terminal's Claude shows that no hook reports (new MCP
   * servers, the folder's trust, a slash command's picker -
   * claude-screen.ts › parseScreenDialog): its title and rows as drawn, and
   * the numbered choices and keys the chat can press for it (`dialogKey`).
   */
  screenDialog: ChatScreenDialog | null;
  /** The last failure (a turn error or a start failure), cleared by the next turn. */
  error: string | null;
  title: string | null;
};

export function initialChatState(): ChatSideState {
  return {
    state: 'stopped',
    agent: null,
    attachments: {},
    modes: null,
    configOptions: [],
    commands: [],
    plan: [],
    usage: null,
    tools: {},
    permissions: [],
    questions: [],
    screenDialog: null,
    queue: [],
    background: [],
    cwd: null,
    error: null,
    title: null,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/** The state a connected agent rests in: blocked on a permission, mid-turn, or idle. */
function settled(s: ChatSideState, inTurn: boolean): ChatLiveState {
  if (s.permissions.length > 0 || s.questions.length > 0) return 'needs-input';
  return inTurn ? 'running' : 'ready';
}

/**
 * Apply one chunk. Returns the SAME object when the chunk changes nothing here
 * (text deltas, the bulk of a stream), so React stores can skip a re-render.
 */
export function reduceChatState(s: ChatSideState, chunk: StreamChunk): ChatSideState {
  switch (chunk.type) {
    case 'RUN_STARTED':
      return { ...s, state: settled(s, true), error: null };
    case 'RUN_FINISHED':
      return {
        ...s,
        state: settled({ ...s, permissions: [], questions: [] }, false),
        permissions: [],
        questions: [],
      };
    case 'RUN_ERROR': {
      const message = asRecord(chunk).message;
      return {
        ...s,
        state: 'ready',
        permissions: [],
        questions: [],
        error: typeof message === 'string' ? message : 'The turn failed.',
      };
    }
    case 'CUSTOM':
      return reduceCustom(s, chunk.name, asRecord(chunk.value));
    default:
      return s;
  }
}

function reduceCustom(s: ChatSideState, name: string, v: Record<string, unknown>): ChatSideState {
  switch (name) {
    case 'double0.starting':
      return { ...s, state: 'starting', error: null };
    case 'double0.agent':
      return {
        ...s,
        agent: {
          name: String(v.name ?? 'agent'),
          title: typeof v.title === 'string' ? v.title : null,
          version: typeof v.version === 'string' ? v.version : null,
          images: v.images === true,
        },
      };
    case 'double0.attachments': {
      const messageId = typeof v.messageId === 'string' ? v.messageId : null;
      if (!messageId || !Array.isArray(v.images)) return s;
      return {
        ...s,
        attachments: {
          ...s.attachments,
          [messageId]: v.images as Array<{ mimeType: string; data: string }>,
        },
      };
    }
    case 'double0.session': {
      const modes = asRecord(v.modes);
      return {
        ...s,
        state: s.state === 'starting' || s.state === 'stopped' ? 'ready' : s.state,
        modes:
          typeof modes.currentModeId === 'string' && Array.isArray(modes.availableModes)
            ? {
                currentModeId: modes.currentModeId,
                availableModes: modes.availableModes as ChatMode[],
              }
            : s.modes,
        configOptions: Array.isArray(v.configOptions)
          ? (v.configOptions as ChatConfigOption[])
          : s.configOptions,
      };
    }
    case 'double0.tool': {
      const id = typeof v.toolCallId === 'string' ? v.toolCallId : null;
      if (!id) return s;
      // A patch: only the fields that changed (acp-translate.ts › toolPatch).
      return {
        ...s,
        tools: { ...s.tools, [id]: { ...s.tools[id], ...(v as unknown as ChatToolDetail) } },
      };
    }
    case 'double0.plan':
      return { ...s, plan: Array.isArray(v.entries) ? (v.entries as ChatPlanEntry[]) : [] };
    case 'double0.modes':
      // The whole mode set at once (the CLI chat reads it off Claude's screen).
      return typeof v.currentModeId === 'string' && Array.isArray(v.availableModes)
        ? {
            ...s,
            modes: {
              currentModeId: v.currentModeId,
              availableModes: v.availableModes as ChatMode[],
            },
          }
        : s;
    case 'double0.mode':
      return typeof v.currentModeId === 'string' && s.modes
        ? { ...s, modes: { ...s.modes, currentModeId: v.currentModeId } }
        : s;
    case 'double0.commands':
      return { ...s, commands: Array.isArray(v.commands) ? (v.commands as ChatCommand[]) : [] };
    case 'double0.config':
      return {
        ...s,
        configOptions: Array.isArray(v.configOptions)
          ? (v.configOptions as ChatConfigOption[])
          : [],
      };
    case 'double0.usage':
      return {
        ...s,
        usage: {
          used: Number(v.used ?? 0),
          size: Number(v.size ?? 0),
          cost: (v.cost as { amount: number; currency: string } | null) ?? null,
        },
      };
    case 'double0.info':
      return typeof v.title === 'string' ? { ...s, title: v.title } : s;
    case 'double0.permission': {
      const requestId = typeof v.requestId === 'string' ? v.requestId : null;
      if (!requestId || s.permissions.some((p) => p.requestId === requestId)) return s;
      const permissions = [
        ...s.permissions,
        {
          requestId,
          toolCallId: String(v.toolCallId ?? ''),
          title: typeof v.title === 'string' ? v.title : null,
          options: Array.isArray(v.options) ? (v.options as ChatPermissionOption[]) : [],
        },
      ];
      return { ...s, permissions, state: 'needs-input' };
    }
    case 'double0.screen-dialog':
      return {
        ...s,
        screenDialog:
          typeof v.title === 'string' && v.title
            ? {
                title: v.title,
                lines: Array.isArray(v.lines)
                  ? v.lines.filter((x): x is string => typeof x === 'string')
                  : [],
                choices: idLabels(v.choices),
                keys: idLabels(v.keys).map(({ id, label }) => ({ id, label })),
              }
            : null,
      };
    case 'double0.cwd':
      return { ...s, cwd: typeof v.cwd === 'string' && v.cwd ? v.cwd : null };
    case 'double0.queue':
      return {
        ...s,
        queue: Array.isArray(v.items)
          ? v.items.filter((x): x is string => typeof x === 'string')
          : [],
      };
    case 'double0.background':
      return { ...s, background: backgroundTasks(v.tasks) };
    case 'double0.question': {
      const requestId = typeof v.requestId === 'string' ? v.requestId : null;
      if (!requestId || s.questions.some((q) => q.requestId === requestId)) return s;
      const questions = [
        ...s.questions,
        {
          requestId,
          toolCallId: String(v.toolCallId ?? ''),
          questions: Array.isArray(v.questions)
            ? (v.questions as ChatQuestionRequest['questions'])
            : [],
        },
      ];
      return { ...s, questions, state: 'needs-input' };
    }
    case 'double0.permission-resolved': {
      const permissions = s.permissions.filter((p) => p.requestId !== v.requestId);
      const questions = s.questions.filter((q) => q.requestId !== v.requestId);
      if (permissions.length === s.permissions.length && questions.length === s.questions.length) {
        return s;
      }
      const inTurn = s.state === 'running' || s.state === 'needs-input';
      return {
        ...s,
        permissions,
        questions,
        state: settled({ ...s, permissions, questions }, inTurn),
      };
    }
    case 'double0.error':
      // A turn error (with RUN_ERROR right behind it) or a start failure.
      return {
        ...s,
        error: typeof v.message === 'string' ? v.message : 'The agent failed.',
        state: s.state === 'starting' ? 'error' : s.state,
        permissions: [],
        questions: [],
      };
    case 'double0.exit':
      return {
        ...s,
        // The agent's own queue, dialog and background work went with it.
        queue: [],
        background: [],
        screenDialog: null,
        state: s.state === 'error' ? 'error' : 'stopped',
        permissions: [],
        questions: [],
      };
    default:
      return s;
  }
}

/**
 * Where a terminal chat's live chunks belong (claude-cli-chat.ts): the
 * conversation they are part of (`epoch` - a new one on every start-over,
 * `/clear` included) and the index of the first of them in that
 * conversation's chunk list. A view that loaded the list up to N applies a
 * live batch from N on and nothing before it - a chunk is never applied twice,
 * whatever order the open's answer and the live batches arrive in (the same
 * message id fed twice read `/clear/clear` in one bubble, 2026-11-09).
 */
export type ChatChunkAt = { epoch: string; from: number };

/** The CUSTOM chunk that opens a terminal chat's conversation and names its epoch. */
export const CHAT_EPOCH_EVENT = 'double0.epoch';

export function chatEpochChunk(epoch: string, timestamp: number): StreamChunk {
  return { type: 'CUSTOM', name: CHAT_EPOCH_EVENT, value: { epoch }, timestamp } as StreamChunk;
}

/** The epoch a conversation's chunk list names (its first chunk); null for a list without one. */
export function chatEpochOf(chunks: readonly StreamChunk[]): string | null {
  const first = chunks[0] as { type?: unknown; name?: unknown; value?: unknown } | undefined;
  if (first?.type !== 'CUSTOM' || first.name !== CHAT_EPOCH_EVENT) return null;
  const epoch = (first.value as { epoch?: unknown } | null)?.epoch;
  return typeof epoch === 'string' ? epoch : null;
}

/**
 * The part of a live batch a view that holds `applied` chunks of `epoch`
 * still needs: `apply` (maybe empty - all of it seen already), `reload` (a
 * batch past a gap, or a new conversation's start - the view starts over from
 * the log) or `ignore` (another conversation's middle: a start-over's reset
 * reloads the view anyway). Pure, for tests.
 */
export function placeLiveChunks(
  view: { epoch: string; applied: number },
  batch: { chunks: StreamChunk[]; at: ChatChunkAt },
): { apply: StreamChunk[] } | 'reload' | 'ignore' {
  const { epoch, from } = batch.at;
  if (epoch !== view.epoch) return from === 0 ? 'reload' : 'ignore';
  if (from > view.applied) return 'reload';
  return { apply: batch.chunks.slice(view.applied - from) };
}
