import type { StreamChunk } from '@tanstack/ai';

/**
 * The chat vocabulary the session daemon's wire and its backends speak for
 * Pro's chats:
 * `pro-protocol.ts` frames them, `chat-server-extension.ts` dispatches to
 * whatever implements `ChatHostApi` / `CliChatsApi`, and main's chat backend
 * reads `ChatHostEvent` off the core's `ExtensionChannel` (`ChatChannel`).
 */
/** An agent's turn state (acp-chat.ts reports it, chat-session-row.ts writes it). */
export type ChatStatus = 'active' | 'needs-input' | 'idle';

/** An image pasted into a chat prompt. */
export type ChatImage = { mimeType: string; data: string };

/**
 * How a chat session runs: its command, folder and the env (PATH) to run it
 * with. `envFrom: 'host'` (a session on a remote host):
 * `env` is an overlay only - the daemon on the host builds the base from its
 * own login env, and main's env never reaches a host agent.
 */
export type ChatLaunch = {
  command: string;
  cwd: string;
  env: Record<string, string>;
  envFrom?: 'host';
};

export type ChatHostEvent =
  | {
      type: 'chat-chunks';
      sessionId: string;
      chunks: StreamChunk[];
      /** A terminal chat's chunks: their conversation and offset (chat-state.ts › ChatChunkAt). */
      at?: { epoch: string; from: number };
    }
  | { type: 'chat-status'; sessionId: string; status: ChatStatus }
  /** Events may have been missed (a daemon socket hiccup): reload the chat from its log. */
  | { type: 'chat-reset'; sessionId: string };

export type ChatResult = { ok: true } | { error: string };

/** One page of a chat's chunk log (a host chat's log crosses the bridge in pages). */
export type ChatLogPage = { chunks: StreamChunk[]; next: number | null; size: number };

/** The daemon ops behind a `ChatBackend` (pro-protocol.ts › PRO_PROTOCOL). */
export type ChatCallOp =
  | 'chatOpen'
  | 'chatPrompt'
  | 'chatCancel'
  | 'chatRespond'
  | 'chatSetMode'
  | 'chatSetConfig'
  | 'chatStop'
  | 'chatForget'
  | 'chatLive'
  | 'chatStopAll'
  // A host chat's log in pages, `chats` cap.
  | 'chatReadLog'
  // The chat view over a terminal's Claude (cli-chat-router.ts).
  | 'cliOpen'
  | 'cliHistory'
  | 'cliPrompt'
  | 'cliCancel'
  | 'cliRespond'
  | 'cliAnswer'
  | 'cliSetMode'
  | 'cliDialogKey'
  | 'cliEditQueue'
  | 'cliRelease';

/**
 * This build's daemon, as the daemon backend exposes it for chats
 * (DaemonBackend › chatChannel): calls go to the daemon of this build only,
 * chat events come from it, and `onLost` fires when it is gone for good.
 */
export type ChatChannel = {
  call<T>(op: ChatCallOp, args: Record<string, unknown>): Promise<T>;
  onEvent(listener: (ev: ChatHostEvent) => void): () => void;
  onLost(listener: () => void): () => void;
  /** The daemon came back after a socket drop: chat events may have been missed. */
  onResync(listener: () => void): () => void;
  /**
   * A remote host's connection dropped - not a loss:
   * its agents keep running there, and a resync follows the reconnect.
   */
  onDrop?(listener: () => void): () => void;
};

/** What `daemon-server.ts` calls on the daemon's chat host (agent-chat/chat-host.ts). */
export type ChatHostApi = {
  /** Running agents - the daemon's idle exit counts them. */
  readonly count: number;
  onEvent(listener: (ev: ChatHostEvent) => void): () => void;
  live(): Array<{ sessionId: string; status: ChatStatus }>;
  has(sessionId: string): boolean;
  readPage(sessionId: string, offset: number, maxBytes: number): Promise<ChatLogPage>;
  open(sessionId: string, launch: ChatLaunch): Promise<StreamChunk[] | null>;
  prompt(
    sessionId: string,
    launch: ChatLaunch,
    text: string,
    images: ChatImage[],
  ): Promise<ChatResult>;
  cancel(sessionId: string): Promise<boolean>;
  respond(sessionId: string, requestId: string, optionId: string | null): boolean;
  setMode(sessionId: string, modeId: string): Promise<ChatResult>;
  setConfig(sessionId: string, configId: string, value: string | boolean): Promise<ChatResult>;
  stop(sessionId: string): boolean;
  forget(sessionId: string): Promise<void>;
  stopAll(opts?: { announce?: boolean }): void;
};

export type CliChatResult = { ok: true } | { error: string };

/**
 * A daemon's `cliOpen` answer: the history's first page and its length then.
 * The rest comes by `cliHistory` pages - never as chunk events, which every
 * window applies: a window already showing the chat took that tail twice
 * (the prompt doubled in its bubble, 2026-11-09).
 */
export type CliOpenReply = { chunks: StreamChunk[]; total: number };

/** Claude's queued prompts, taken back (joined by newlines, as Claude joins them), or why not. */
export type CliEditQueueResult = { ok: true; text: string } | { error: string };

/** What `daemon-server.ts` calls on the chat views over terminals (agent-chat/claude-cli-chat.ts). */
export type CliChatsApi = {
  open(ptyId: string, viewer?: string): Promise<StreamChunk[] | null>;
  history(ptyId: string, from: number, to: number, epoch?: string): StreamChunk[] | null;
  prompt(ptyId: string, text: string, images?: ChatImage[]): Promise<CliChatResult>;
  cancel(ptyId: string): Promise<boolean>;
  respond(ptyId: string, requestId: string, optionId: string | null): Promise<boolean>;
  setMode(ptyId: string, modeId: string): Promise<CliChatResult>;
  /** Press a key of the dialog on the tab's screen (claude-screen.ts › dialogKeyInput). */
  dialogKey(ptyId: string, keyId: string): Promise<CliChatResult>;
  /** Take Claude's queued prompts back out of its queue, to edit them (claude-cli-chat.ts). */
  editQueue(ptyId: string): Promise<CliEditQueueResult>;
  answer(ptyId: string, requestId: string, answers: Record<string, string>): Promise<boolean>;
  release(ptyId: string, viewer: string): void;
  releaseViewers(match: (viewer: string) => boolean): void;
  disposeAll(): Promise<void>;
};
