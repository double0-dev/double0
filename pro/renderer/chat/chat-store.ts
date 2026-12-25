import { useSyncExternalStore } from 'react';
import { StreamProcessor, type StreamChunk, type UIMessage } from '@tanstack/ai';
import {
  chatEpochOf,
  initialChatState,
  placeLiveChunks,
  reduceChatState,
  type ChatChunkAt,
  type ChatSideState,
} from '../../main/agent-chat/chat-state';

/**
 * A chat session's view state in this window:
 * the messages - TanStack AI's `StreamProcessor` over the session's AG-UI
 * chunks - and the side state (`chat-state.ts`) for tools, plan, modes,
 * permissions. Main owns the stream: `chat:open` returns the whole log, live
 * chunks follow on `chat:chunks`. Every window builds the same state from the
 * same stream, so tear-offs and reloads need nothing special.
 */
/** A pasted image, base64 without the data-URL prefix (ACP's image block). */
export type ChatAttachment = { mimeType: string; data: string };

export type ChatView = {
  loaded: boolean;
  messages: UIMessage[];
  side: ChatSideState;
};

type Entry = {
  view: ChatView;
  /** Replaced on a reload. */
  processor: StreamProcessor;
  /** Bumped by a reload: a `chat:open` answer for an older generation is dropped. */
  generation: number;
  /** Live batches that arrived while `chat:open` was in flight. */
  buffered: LiveBatch[] | null;
  /**
   * A terminal chat's conversation this view shows and how many of its
   * chunks it applied (chat-state.ts › placeLiveChunks); null epoch = not
   * known (an ACP chat, or no conversation yet).
   */
  epoch: string | null;
  applied: number;
  listeners: Set<() => void>;
  /** A frame is scheduled to publish the next view. */
  scheduled: boolean;
  dirtyMessages: boolean;
  /** The next publish rebuilds every message (the log just loaded). */
  fullRefresh: boolean;
  /** The log arrived: the next publish shows it AND marks the view loaded - together. */
  loadPending: boolean;
  /** `useSyncExternalStore`'s subscribe, made once: a fresh one per render resubscribed every frame. */
  subscribe: (listener: () => void) => () => void;
};

/** One `chat:chunks` delivery: `at` places a terminal chat's chunks in their conversation. */
type LiveBatch = { chunks: StreamChunk[]; at?: ChatChunkAt };

const entries = new Map<string, Entry>();
let unsubscribeChunks: (() => void) | null = null;

/**
 * The log `chat:open` returned and the live chunks that arrived while it was in
 * flight can overlap: a chunk emitted between main reading the log and sending
 * the reply is in both. Main appends to the log before broadcasting, in the
 * same order, so the overlap is a suffix of the log equal to a prefix of the
 * buffer - drop that prefix. Pure, for tests.
 */
export function mergeLogAndLive(log: StreamChunk[], live: StreamChunk[]): StreamChunk[] {
  const key = (c: StreamChunk) => JSON.stringify(c);
  const max = Math.min(log.length, live.length);
  for (let k = max; k > 0; k--) {
    let same = true;
    for (let i = 0; i < k && same; i++) {
      same = key(log[log.length - k + i]) === key(live[i]);
    }
    if (same) return [...log, ...live.slice(k)];
  }
  return [...log, ...live];
}

function ensureSubscribed(): void {
  if (unsubscribeChunks) return;
  const chat = window.api?.chat;
  if (!chat) return;
  unsubscribeChunks = chat.onChunks(({ sessionId, chunks, reset, at }) => {
    const entry = entries.get(sessionId);
    if (!entry) return;
    if (reset) {
      // Main missed events (a daemon socket hiccup), or a terminal chat
      // started over (`/clear`): start over from the log.
      reload(sessionId, entry);
      return;
    }
    const batch: LiveBatch = at ? { chunks, at } : { chunks };
    if (entry.buffered) entry.buffered.push(batch);
    else receive(sessionId, entry, batch);
  });
}

/**
 * A live batch on a loaded view. A terminal chat's batch is placed by its
 * offset: what the view applied already is skipped, so neither the open's
 * answer overlapping the live stream nor a batch delivered twice can feed a
 * message the same chunk again.
 */
function receive(sessionId: string, entry: Entry, { chunks, at }: LiveBatch): void {
  if (!at) {
    apply(entry, chunks);
    return;
  }
  // No conversation known yet: one that starts here is this view's.
  if (entry.epoch === null) {
    if (at.from !== 0) {
      reload(sessionId, entry);
      return;
    }
    entry.epoch = at.epoch;
    entry.applied = 0;
  }
  const placed = placeLiveChunks({ epoch: entry.epoch, applied: entry.applied }, { chunks, at });
  if (placed === 'reload') reload(sessionId, entry);
  else if (placed !== 'ignore') {
    entry.applied = Math.max(entry.applied, at.from + chunks.length);
    apply(entry, placed.apply);
  }
}

function apply(entry: Entry, chunks: StreamChunk[]): void {
  let side = entry.view.side;
  for (const chunk of chunks) {
    entry.processor.processChunk(chunk);
    side = reduceChatState(side, chunk);
    if (chunk.type !== 'CUSTOM') entry.dirtyMessages = true;
  }
  if (side !== entry.view.side) entry.view = { ...entry.view, side };
  schedule(entry);
}

/** Publish at most once a frame - a streaming answer is many tiny chunks. */
function schedule(entry: Entry): void {
  if (entry.scheduled) return;
  entry.scheduled = true;
  const run = () => {
    entry.scheduled = false;
    if (entry.dirtyMessages) {
      entry.dirtyMessages = false;
      entry.view = { ...entry.view, messages: nextMessages(entry) };
      entry.fullRefresh = false;
    }
    // Loaded only with the messages it loaded: a render in between saw
    // `loaded` with no messages and took the whole history for new.
    if (entry.loadPending) {
      entry.loadPending = false;
      entry.view = { ...entry.view, loaded: true };
    }
    for (const l of entry.listeners) l();
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
  else setTimeout(run, 0);
}

/**
 * The messages to publish. Live chunks only ever touch the turn in flight - its
 * user message and its assistant message, the last two - so earlier messages
 * keep their object identity and their memoized rows skip re-rendering (and
 * re-parsing markdown) on every streamed frame. The processor mutates messages
 * in place, so the ones that may have changed are copied for React to see.
 */
export function nextMessages(entry: {
  processor: { getMessages: () => UIMessage[] };
  view: { messages: UIMessage[] };
  fullRefresh: boolean;
}): UIMessage[] {
  const fresh = entry.processor.getMessages();
  const prev = entry.view.messages;
  const stableUntil = entry.fullRefresh ? 0 : Math.max(0, fresh.length - 2);
  return fresh.map((m, i) =>
    i < stableUntil && prev[i]?.id === m.id ? prev[i] : { ...m, parts: [...m.parts] },
  );
}

/** Load (or reload) a chat from its log, keeping live chunks that arrive meanwhile. */
function hydrate(sessionId: string, entry: Entry): void {
  const generation = entry.generation;
  void (async () => {
    const cli = cliPtyId(sessionId);
    const res = await (
      cli !== null ? window.api?.cliChat?.open(cli) : window.api?.chat?.open(sessionId)
    )?.catch(() => null);
    // Forgotten, or reloaded meanwhile (that reload's own open applies the log).
    if (entries.get(sessionId) !== entry || entry.generation !== generation) return;
    const batches = entry.buffered ?? [];
    entry.buffered = null;
    entry.loadPending = true;
    const log = res?.chunks ?? null;
    const epoch = log ? chatEpochOf(log) : null;
    if (epoch !== null || batches.some((b) => b.at)) {
      // A terminal chat: the log up to its length, then each live batch from
      // where the view stands.
      entry.epoch = epoch;
      entry.applied = log?.length ?? 0;
      // Even empty: the publish marks the view loaded.
      apply(entry, log ?? []);
      for (const b of batches) {
        // A batch may reload the view: the rest belong to that reload's open.
        if (entry.generation !== generation) return;
        receive(sessionId, entry, b);
      }
      return;
    }
    const live = batches.flatMap((b) => b.chunks);
    apply(entry, log ? mergeLogAndLive(log, live) : live);
  })();
}

/** Throw away what this window built and rebuild it from the log. */
function reload(sessionId: string, entry: Entry): void {
  entry.generation += 1;
  entry.processor = new StreamProcessor();
  entry.buffered = [];
  entry.epoch = null;
  entry.applied = 0;
  entry.fullRefresh = true;
  entry.dirtyMessages = true;
  entry.view = { loaded: false, messages: [], side: initialChatState() };
  for (const l of entry.listeners) l();
  hydrate(sessionId, entry);
}

function entryFor(sessionId: string): Entry {
  let entry = entries.get(sessionId);
  if (entry) return entry;
  entry = {
    view: { loaded: false, messages: [], side: initialChatState() },
    processor: new StreamProcessor(),
    generation: 0,
    buffered: [],
    epoch: null,
    applied: 0,
    listeners: new Set(),
    scheduled: false,
    dirtyMessages: false,
    fullRefresh: true,
    loadPending: false,
    subscribe: (listener) => {
      created.listeners.add(listener);
      return () => {
        created.listeners.delete(listener);
        if (created.listeners.size === 0) scheduleRelease(sessionId, created);
      };
    },
  };
  const created = entry;
  entries.set(sessionId, entry);
  ensureSubscribed();
  hydrate(sessionId, entry);
  return entry;
}

/** Subscribe to a chat session's view; opening it loads the log and brings the agent up. */
export function useChatSession(sessionId: string): ChatView {
  const entry = entryFor(sessionId);
  const view = useSyncExternalStore(entry.subscribe, () => entry.view);
  // A stopped agent (exited, or stopped after an edit) is not restarted here -
  // an agent that exits at once would loop; the next prompt starts it.
  return view;
}

/** How long an unwatched CLI chat keeps its state here (a remount or tab switch is quick). */
const CLI_RELEASE_MS = 5000;

/**
 * A CLI chat no view shows any more: drop it here and tell main, which stops
 * following a tab no window shows (the conversation is the transcript - the
 * next view reloads it). ACP chats stay: their agents and logs are main's.
 */
function scheduleRelease(key: string, entry: Entry): void {
  const ptyId = cliPtyId(key);
  if (ptyId === null) return;
  setTimeout(() => {
    if (entry.listeners.size > 0 || entries.get(key) !== entry) return;
    entries.delete(key);
    void window.api?.cliChat?.release(ptyId);
  }, CLI_RELEASE_MS);
}

/**
 * Whether a prompt to this chat may carry images: always for a terminal's
 * CLI (main saves them as files it pastes), else what the ACP agent
 * advertised - true while unknown (no view loaded it yet); main and the
 * agent still have the last word.
 */
export function chatAcceptsImages(key: string): boolean {
  if (cliPtyId(key) !== null) return true;
  const agent = entries.get(key)?.view.side.agent;
  return agent ? agent.images : true;
}

/** Drop a chat's state in this window (the session was deleted). */
export function forgetChatSession(sessionId: string): void {
  entries.delete(sessionId);
}

export { cliViewKey } from '@renderer/lib/session/pty-ids';

export function cliPtyId(key: string): string | null {
  return key.startsWith('cli:') ? key.slice(4) : null;
}

export const chatActions = {
  prompt: (sessionId: string, text: string, images: ChatAttachment[] = []) => {
    const cli = cliPtyId(sessionId);
    const res =
      cli !== null
        ? window.api?.cliChat?.prompt(cli, text, images)
        : window.api?.chat?.prompt(sessionId, text, images);
    return res ?? Promise.resolve({ error: 'unavailable' });
  },
  cancel: (sessionId: string) => {
    const cli = cliPtyId(sessionId);
    return cli !== null ? window.api?.cliChat?.cancel(cli) : window.api?.chat?.cancel(sessionId);
  },
  respondPermission: (sessionId: string, requestId: string, optionId: string | null) => {
    const cli = cliPtyId(sessionId);
    return cli !== null
      ? window.api?.cliChat?.respondPermission(cli, requestId, optionId)
      : window.api?.chat?.respondPermission(sessionId, requestId, optionId);
  },
  /** Answer the agent's question (CLI chats): question text → the answer. */
  answer: (sessionId: string, requestId: string, answers: Record<string, string>) => {
    const cli = cliPtyId(sessionId);
    return cli !== null
      ? window.api?.cliChat?.answer(cli, requestId, answers)
      : Promise.resolve(false);
  },
  setMode: (sessionId: string, modeId: string) => {
    const cli = cliPtyId(sessionId);
    return cli !== null
      ? window.api?.cliChat?.setMode(cli, modeId)
      : window.api?.chat?.setMode(sessionId, modeId);
  },
  /** Press a key of the dialog a terminal's Claude shows (CLI chats only). */
  dialogKey: (sessionId: string, keyId: string): Promise<{ ok?: boolean; error?: string }> => {
    const cli = cliPtyId(sessionId);
    const res = cli !== null ? window.api?.cliChat?.dialogKey(cli, keyId) : undefined;
    return res ?? Promise.resolve({ error: 'unavailable' });
  },
  /** Take a terminal Claude's queued prompts back into the composer (CLI chats only). */
  editQueue: (sessionId: string): Promise<{ ok?: boolean; text?: string; error?: string }> => {
    const cli = cliPtyId(sessionId);
    const res = cli !== null ? window.api?.cliChat?.editQueue(cli) : undefined;
    return res ?? Promise.resolve({ error: 'unavailable' });
  },
  /** Stop the agent process (a start that hangs, or the user changed their mind). */
  // A terminal's Claude is stopped in its terminal, never from here.
  stop: (sessionId: string) =>
    cliPtyId(sessionId) !== null ? Promise.resolve(false) : window.api?.chat?.stop(sessionId),
  setConfig: (sessionId: string, configId: string, value: string | boolean) =>
    window.api?.chat?.setConfig(sessionId, configId, value),
};

/** Test seam: forget every entry and the subscription. */
export function resetChatStoreForTests(): void {
  entries.clear();
  unsubscribeChunks?.();
  unsubscribeChunks = null;
}
