/**
 * Every chat session's agent in one process:
 * the session daemon (phase 4 - chats outlive the app) or, when no daemon
 * runs, main itself. Pure node, no Electron, no database: the caller passes
 * how to launch a session (`ChatLaunch`) and hears chunks and statuses as
 * events. chat-ipc.ts drives it through a `ChatBackend` (chat-backend.ts).
 *
 * Owns, per session: the `AcpChat`, the `ChatLog` (one instance - its append
 * queue orders reads and deletes after writes in flight), creation dedupe
 * (two windows opening at once share one agent) and the deleted set (a
 * creation in flight for a deleted session never finishes).
 */
import type { StreamChunk } from '@tanstack/ai';
import { AcpChat, type AcpChatOptions, type ChatStatus } from './acp-chat';
import type { ChatImage } from './acp-translate';
import { ChatLog, assertChatSessionId, danglingRunCloser } from './chat-log';

// The wire vocabulary is core's (daemon/chat-host-api.ts):
// the daemon dispatches to a `ChatHostApi`, which this class implements.
import type {
  ChatHostApi,
  ChatHostEvent,
  ChatLaunch,
  ChatLogPage,
  ChatResult,
} from '../../daemon/chat-host-api';
export type { ChatHostEvent, ChatLaunch, ChatResult };

export type ChatHostOptions = {
  /** Folder holding every chat's log (`<userData>/agent-chats`). */
  root: string;
  /** Test seam (AcpChat's), defaults to spawning the command. */
  connect?: AcpChatOptions['connect'];
  /**
   * A daemon on a remote host: the env an agent starts
   * from, built on the host - its login env, the agent forward, `d0` for
   * `chat:<session>`. Set, a launch must say `envFrom: 'host'` (else it is
   * refused: main's env must never reach a host agent) and its own env is an
   * overlay laid on top, `DOUBLE0_*` / `ELECTRON_*` names dropped. Unset (the
   * laptop's daemon, main), a host launch is refused instead - it carries no
   * PATH to run with.
   */
  hostEnv?: (sessionId: string) => Record<string, string>;
};

/** Refused launches. */
export const HOST_ENV_REQUIRED = 'host env required';
export const HOST_ENV_UNAVAILABLE = 'host env unavailable';

/**
 * The env an agent starts with. A host launch: the host's own env plus the
 * launch's overlay minus double0's and Electron's names (the laptop's
 * `agentEnv` rule). Pure, for tests.
 */
export function launchEnvOf(
  launch: ChatLaunch,
  hostEnv: Record<string, string> | null,
): Record<string, string> {
  if (!hostEnv) return launch.env;
  const out = { ...hostEnv };
  for (const [k, v] of Object.entries(launch.env)) {
    if (/^(DOUBLE0_|ELECTRON_)/.test(k)) continue;
    out[k] = v;
  }
  return out;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class ChatHost implements ChatHostApi {
  private readonly chats = new Map<string, AcpChat>();
  private readonly logs = new Map<string, ChatLog>();
  private readonly creating = new Map<string, Promise<AcpChat | null>>();
  private readonly deleted = new Set<string>();
  private readonly statuses = new Map<string, ChatStatus>();
  /** The newest launch each chat was asked with: its env starts the next agent. */
  private readonly launches = new Map<string, ChatLaunch>();
  /**
   * Bumped by `stopAll` (all sessions) and `stop` (one): a creation that
   * started before the stop must not register its agent after it.
   */
  private epoch = 0;
  private readonly stopEpochs = new Map<string, number>();
  private readonly listeners = new Set<(ev: ChatHostEvent) => void>();

  constructor(private readonly opts: ChatHostOptions) {}

  onEvent(listener: (ev: ChatHostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** How many agent processes run here (the daemon stays up while any does). */
  get count(): number {
    let n = 0;
    for (const chat of this.chats.values()) if (chat.alive) n += 1;
    return n;
  }

  /** The chats with an agent here and their live status (an app reattaching asks). */
  live(): Array<{ sessionId: string; status: ChatStatus }> {
    return [...this.chats]
      .filter(([, chat]) => chat.alive)
      .map(([sessionId]) => ({ sessionId, status: this.statuses.get(sessionId) ?? 'idle' }));
  }

  /** Whether an agent runs here for this session now (a `d0 browser` request for `chat:<id>`). */
  has(sessionId: string): boolean {
    return this.chats.get(sessionId)?.alive === true;
  }

  /** One page of the session's log (`chatReadLog`). */
  readPage(sessionId: string, offset: number, maxBytes: number): Promise<ChatLogPage> {
    assertChatSessionId(sessionId);
    return this.logFor(sessionId).readPage(offset, maxBytes);
  }

  /** The session's whole chunk log (after the writes in flight). */
  read(sessionId: string): Promise<StreamChunk[]> {
    assertChatSessionId(sessionId);
    return this.logFor(sessionId).read();
  }

  /** The log, with the agent brought up (resuming the conversation) - what viewing a chat does. */
  async open(sessionId: string, launch: ChatLaunch): Promise<StreamChunk[] | null> {
    const chat = await this.chatFor(sessionId, launch);
    if (!chat) return null;
    const chunks = await this.logFor(sessionId).read();
    void chat.start();
    return chunks;
  }

  async prompt(
    sessionId: string,
    launch: ChatLaunch,
    text: string,
    images: ChatImage[],
  ): Promise<ChatResult> {
    const chat = await this.chatFor(sessionId, launch);
    if (!chat) return { error: 'not a chat session' };
    try {
      await chat.prompt(text, images);
      return { ok: true };
    } catch (error) {
      return { error: errorText(error) };
    }
  }

  async cancel(sessionId: string): Promise<boolean> {
    const chat = this.chats.get(sessionId);
    if (!chat) return false;
    await chat.cancel();
    return true;
  }

  respond(sessionId: string, requestId: string, optionId: string | null): boolean {
    return this.chats.get(sessionId)?.respondPermission(requestId, optionId) ?? false;
  }

  async setMode(sessionId: string, modeId: string): Promise<ChatResult> {
    const chat = this.chats.get(sessionId);
    if (!chat) return { error: 'The agent is not running.' };
    try {
      await chat.setMode(modeId);
      return { ok: true };
    } catch (error) {
      return { error: errorText(error) };
    }
  }

  async setConfig(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<ChatResult> {
    const chat = this.chats.get(sessionId);
    if (!chat) return { error: 'The agent is not running.' };
    try {
      await chat.setConfigOption(configId, value);
      return { ok: true };
    } catch (error) {
      return { error: errorText(error) };
    }
  }

  /** Stop the agent and tell every window (the command was edited); the log stays. */
  stop(sessionId: string): boolean {
    this.stopEpochs.set(sessionId, (this.stopEpochs.get(sessionId) ?? 0) + 1);
    const chat = this.chats.get(sessionId);
    chat?.dispose({ announce: true });
    this.chats.delete(sessionId);
    this.settle(sessionId);
    return !!chat;
  }

  /** The session was deleted: stop its agent silently and remove its log for good. */
  async forget(sessionId: string): Promise<void> {
    assertChatSessionId(sessionId);
    this.deleted.add(sessionId);
    this.chats.get(sessionId)?.dispose();
    this.chats.delete(sessionId);
    this.settle(sessionId);
    // Wait out a creation in flight (it returns null now) before the folder goes.
    await this.creating.get(sessionId)?.catch(() => null);
    await this.logFor(sessionId).remove();
    this.logs.delete(sessionId);
    this.launches.delete(sessionId);
  }

  /**
   * Stop every agent. Silent on app quit / daemon shutdown; `announce` (Stop
   * all sessions, the app stays up) closes running turns and tells the open
   * views, which would otherwise keep showing a live agent (review, 2026-10-06).
   */
  stopAll({ announce = false }: { announce?: boolean } = {}): void {
    this.epoch += 1;
    for (const [sessionId, chat] of this.chats) {
      chat.dispose({ announce });
      this.settle(sessionId);
    }
    this.chats.clear();
  }

  /**
   * A silent dispose sends no status of its own: whoever follows the chat
   * (main's busy counts and row) hears it is idle now.
   */
  private settle(sessionId: string): void {
    const was = this.statuses.get(sessionId);
    this.statuses.delete(sessionId);
    if (was && was !== 'idle') this.emit({ type: 'chat-status', sessionId, status: 'idle' });
  }

  // --- internals -------------------------------------------------------------

  private emit(ev: ChatHostEvent): void {
    for (const l of this.listeners) l(ev);
  }

  private logFor(sessionId: string): ChatLog {
    let log = this.logs.get(sessionId);
    if (!log) {
      // A host's logs are owner-only.
      log = new ChatLog(this.opts.root, sessionId, { private: !!this.opts.hostEnv });
      this.logs.set(sessionId, log);
    }
    return log;
  }

  private chatFor(sessionId: string, launch: ChatLaunch): Promise<AcpChat | null> {
    assertChatSessionId(sessionId);
    // Before anything is remembered or started: a launch this daemon cannot
    // give the right env to never runs.
    if (this.opts.hostEnv && launch.envFrom !== 'host') {
      return Promise.reject(new Error(HOST_ENV_REQUIRED));
    }
    if (!this.opts.hostEnv && launch.envFrom === 'host') {
      return Promise.reject(new Error(HOST_ENV_UNAVAILABLE));
    }
    if (this.deleted.has(sessionId)) return Promise.resolve(null);
    // A chat outlives the launch that made it: an agent (re)started later
    // takes the env of the latest one - a replaced or removed key applies
    // from the next start on (review, 2026-10-06).
    this.launches.set(sessionId, launch);
    const existing = this.chats.get(sessionId);
    if (existing) return Promise.resolve(existing);
    const inFlight = this.creating.get(sessionId);
    if (inFlight) return inFlight;
    const epoch = this.epoch;
    const stopEpoch = this.stopEpochs.get(sessionId) ?? 0;
    const made = (async () => {
      const log = this.logFor(sessionId);
      // A log left mid-turn by a quit or crash is closed before anyone reads it.
      await log.append(danglingRunCloser(await log.read()));
      if (this.deleted.has(sessionId)) return null;
      // Stopped while this creation ran: the stop wins.
      if (this.epoch !== epoch || (this.stopEpochs.get(sessionId) ?? 0) !== stopEpoch) return null;
      const chat = new AcpChat({
        sessionId,
        command: launch.command,
        cwd: launch.cwd,
        log,
        env: async () =>
          launchEnvOf(
            this.launches.get(sessionId) ?? launch,
            this.opts.hostEnv ? this.opts.hostEnv(sessionId) : null,
          ),
        connect: this.opts.connect,
        emit: (chunks) => this.emit({ type: 'chat-chunks', sessionId, chunks }),
        onStatus: (status) => {
          this.statuses.set(sessionId, status);
          this.emit({ type: 'chat-status', sessionId, status });
        },
      });
      this.chats.set(sessionId, chat);
      return chat;
    })().finally(() => this.creating.delete(sessionId));
    this.creating.set(sessionId, made);
    return made;
  }
}
