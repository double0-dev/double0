/**
 * Where chat agents run: in the
 * session daemon - so they keep working after the app quits, like terminals
 * - or, when no daemon runs, in main. chat-ipc.ts talks to a
 * `ChatBackend` and never knows which.
 */
import type { StreamChunk } from '@tanstack/ai';
import type { ChatImage } from './acp-translate';
import type { ChatHost, ChatHostEvent, ChatLaunch, ChatResult } from './chat-host';
import type { ChatStatus } from './acp-chat';
import type { ChatCallOp, ChatChannel } from '../../daemon/chat-host-api';

export interface ChatBackend {
  onEvent(listener: (ev: ChatHostEvent) => void): () => void;
  /** Bring the agent up; false = not a chat session (deleted, stopped meanwhile). */
  open(sessionId: string, launch: ChatLaunch): Promise<boolean>;
  prompt(
    sessionId: string,
    launch: ChatLaunch,
    text: string,
    images: ChatImage[],
  ): Promise<ChatResult>;
  cancel(sessionId: string): Promise<boolean>;
  respond(sessionId: string, requestId: string, optionId: string | null): Promise<boolean>;
  setMode(sessionId: string, modeId: string): Promise<ChatResult>;
  setConfig(sessionId: string, configId: string, value: string | boolean): Promise<ChatResult>;
  stop(sessionId: string): Promise<boolean>;
  forget(sessionId: string): Promise<void>;
  /** The chats whose agent runs right now (after an app restart: the ones the daemon kept). */
  live(): Promise<Array<{ sessionId: string; status: ChatStatus }>>;
  /** Stop every agent (Settings › Sessions › Stop all, a stopping quit). */
  stopAll(): Promise<void>;
}

/** A `ChatHost` in this process. */
export function inProcessChatBackend(host: ChatHost): ChatBackend {
  return {
    onEvent: (l) => host.onEvent(l),
    open: async (id, launch) => (await host.open(id, launch)) !== null,
    prompt: (id, launch, text, images) => host.prompt(id, launch, text, images),
    cancel: (id) => host.cancel(id),
    respond: async (id, requestId, optionId) => host.respond(id, requestId, optionId),
    setMode: (id, modeId) => host.setMode(id, modeId),
    setConfig: (id, configId, value) => host.setConfig(id, configId, value),
    stop: async (id) => host.stop(id),
    forget: (id) => host.forget(id),
    live: async () => host.live(),
    // Settings › Stop all only (a quit stops the host directly): announced.
    stopAll: async () => host.stopAll({ announce: true }),
  };
}

// Core vocabulary.
export type { ChatCallOp, ChatChannel } from '../../daemon/chat-host-api';

/** What a daemon chat backend says when its daemon is away or gone (a host names itself). */
export type DaemonChatWords = {
  /** A call that could not reach the daemon. */
  unreachable: string;
  /** The daemon is gone for good: the open turns end with this. */
  lost: string;
  /** A remote host dropped: shown in every chat it was running a turn for. */
  dropped?: string;
};

const LOCAL_WORDS: DaemonChatWords = {
  unreachable: 'The session daemon is not reachable.',
  lost: 'The session daemon stopped - the agent is gone.',
};

/** The words for a host's chats. */
export function hostChatWords(label: string): Required<DaemonChatWords> {
  return {
    unreachable: `${label} is unreachable - the agent keeps running there.`,
    lost: `The session daemon on ${label} stopped - the agent is gone.`,
    dropped: `${label} is unreachable - the agent keeps running there.`,
  };
}

const runStarted = (c: StreamChunk) => c.type === 'RUN_STARTED';
const runEnded = (c: StreamChunk) => c.type === 'RUN_FINISHED' || c.type === 'RUN_ERROR';

/** Chats in the session daemon. */
export class DaemonChatBackend implements ChatBackend {
  private readonly listeners = new Set<(ev: ChatHostEvent) => void>();
  /**
   * What main has heard per chat - the open run and the last status - so a
   * daemon that dies takes nobody's chat down silently: each open turn is
   * closed with the reason and every busy session goes idle.
   */
  private readonly openRun = new Map<string, string>();
  private readonly busy = new Set<string>();

  constructor(
    private readonly channel: ChatChannel,
    private readonly log: (message: string) => void = () => {},
    /** Terminal chat keys (`cli:<ptyId>`) windows follow in the daemon. */
    private readonly followedCli: () => Iterable<string> = () => [],
    private readonly words: DaemonChatWords = LOCAL_WORDS,
  ) {
    channel.onEvent((ev) => {
      if (ev.type === 'chat-chunks') {
        for (const c of ev.chunks) {
          if (runStarted(c)) this.openRun.set(ev.sessionId, (c as { runId: string }).runId);
          else if (runEnded(c)) this.openRun.delete(ev.sessionId);
        }
      } else if (ev.type === 'chat-status') {
        if (ev.status === 'idle') {
          // Idle = no turn: nothing of this chat is left to close on a loss.
          this.busy.delete(ev.sessionId);
          this.openRun.delete(ev.sessionId);
        } else this.busy.add(ev.sessionId);
      }
      this.emit(ev);
    });
    channel.onLost(() => this.onLost());
    channel.onResync(() => void this.onResync());
    channel.onDrop?.(() => this.onDrop());
  }

  /**
   * A host dropped: nothing is closed - the agent keeps running there and the
   * reconnect reloads every chat from the host's log (`chat-reset`). The
   * chats with a turn open hear why nothing arrives meanwhile.
   */
  private onDrop(): void {
    const title = this.words.dropped;
    if (!title) return;
    const now = Date.now();
    for (const sessionId of new Set([...this.openRun.keys(), ...this.busy])) {
      this.emit({
        type: 'chat-chunks',
        sessionId,
        chunks: [
          {
            type: 'CUSTOM',
            name: 'double0.notice',
            value: { severity: 'warning', title, description: null },
            timestamp: now,
          } as StreamChunk,
        ],
      });
    }
  }

  /**
   * The daemon is back after a socket drop: whatever it sent in the gap is
   * gone. Every chat main was following reloads from its log (the daemon
   * wrote it all), and the statuses are read again.
   */
  private async onResync(): Promise<void> {
    const known = new Set([...this.openRun.keys(), ...this.busy]);
    this.openRun.clear();
    for (const sessionId of known) this.emit({ type: 'chat-reset', sessionId });
    // Terminal chats too, idle ones included: the daemon dropped the old
    // connection's viewers, so a view that does not reopen stops updating
    // (review, 2026-10-06). Reloading reopens - and names the viewer again.
    for (const key of new Set(this.followedCli())) {
      if (!known.has(key)) this.emit({ type: 'chat-reset', sessionId: key });
    }
    const live = new Map((await this.live()).map((l) => [l.sessionId, l.status]));
    for (const sessionId of new Set([...known, ...live.keys()])) {
      const status = live.get(sessionId) ?? 'idle';
      if (status === 'idle') this.busy.delete(sessionId);
      else this.busy.add(sessionId);
      this.emit({ type: 'chat-status', sessionId, status });
    }
  }

  onEvent(listener: (ev: ChatHostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(ev: ChatHostEvent): void {
    for (const l of this.listeners) l(ev);
  }

  private onLost(): void {
    const sessions = new Set([...this.openRun.keys(), ...this.busy]);
    if (sessions.size > 0) this.log(`session daemon gone with ${sessions.size} chat(s) running`);
    const now = Date.now();
    for (const sessionId of sessions) {
      const runId = this.openRun.get(sessionId);
      const message = this.words.lost;
      const chunks: StreamChunk[] = [
        {
          type: 'CUSTOM',
          name: 'double0.error',
          value: { message },
          timestamp: now,
        } as StreamChunk,
        ...(runId
          ? [
              {
                type: 'RUN_FINISHED',
                runId,
                threadId: sessionId,
                finishReason: null,
                timestamp: now,
              } as StreamChunk,
            ]
          : []),
        {
          type: 'CUSTOM',
          name: 'double0.exit',
          value: { code: null, signal: null },
          timestamp: now,
        } as StreamChunk,
      ];
      this.emit({ type: 'chat-chunks', sessionId, chunks });
      this.emit({ type: 'chat-status', sessionId, status: 'idle' });
    }
    this.openRun.clear();
    this.busy.clear();
  }

  private async call<T>(op: ChatCallOp, args: Record<string, unknown>, fallback: T): Promise<T> {
    try {
      return await this.channel.call<T>(op, args);
    } catch (err) {
      this.log(`${op} failed: ${String(err)}`);
      return fallback;
    }
  }

  open(sessionId: string, launch: ChatLaunch): Promise<boolean> {
    return this.call('chatOpen', { sessionId, launch }, false);
  }
  prompt(
    sessionId: string,
    launch: ChatLaunch,
    text: string,
    images: ChatImage[],
  ): Promise<ChatResult> {
    return this.call<ChatResult>(
      'chatPrompt',
      { sessionId, launch, text, images },
      { error: this.words.unreachable },
    );
  }
  cancel(sessionId: string): Promise<boolean> {
    return this.call('chatCancel', { sessionId }, false);
  }
  respond(sessionId: string, requestId: string, optionId: string | null): Promise<boolean> {
    return this.call('chatRespond', { sessionId, requestId, optionId }, false);
  }
  setMode(sessionId: string, modeId: string): Promise<ChatResult> {
    return this.call<ChatResult>(
      'chatSetMode',
      { sessionId, modeId },
      { error: this.words.unreachable },
    );
  }
  setConfig(sessionId: string, configId: string, value: string | boolean): Promise<ChatResult> {
    return this.call<ChatResult>(
      'chatSetConfig',
      { sessionId, configId, value },
      { error: this.words.unreachable },
    );
  }
  stop(sessionId: string): Promise<boolean> {
    return this.call('chatStop', { sessionId }, false);
  }
  async forget(sessionId: string): Promise<void> {
    await this.call('chatForget', { sessionId }, undefined);
  }
  live(): Promise<Array<{ sessionId: string; status: ChatStatus }>> {
    return this.call('chatLive', {}, []);
  }
  async stopAll(): Promise<void> {
    await this.call('chatStopAll', {}, undefined);
  }
}

/**
 * The daemon's chats once the terminal backend settled on the daemon, main's
 * own `ChatHost` when it fell back in-process. Calls made before the decision
 * wait for it.
 */
export function createChatBackend(opts: {
  /** Resolves to the daemon's chat channel, or null when terminals stay in-process. */
  channel: Promise<ChatChannel | null>;
  inProcess: () => ChatBackend;
  log: (message: string) => void;
  /** Terminal chat keys windows follow in the daemon (reset on a resync). */
  followedCli?: () => Iterable<string>;
}): ChatBackend {
  const listeners = new Set<(ev: ChatHostEvent) => void>();
  const chosen: Promise<ChatBackend> = opts.channel
    .catch(() => null)
    .then((channel) => {
      const backend = channel
        ? new DaemonChatBackend(channel, opts.log, opts.followedCli)
        : opts.inProcess();
      if (!channel) opts.log('chats run in-process (no session daemon)');
      backend.onEvent((ev) => {
        for (const l of listeners) l(ev);
      });
      return backend;
    });
  const via = <T>(fn: (b: ChatBackend) => Promise<T>): Promise<T> => chosen.then(fn);
  return {
    onEvent: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: (id, launch) => via((b) => b.open(id, launch)),
    prompt: (id, launch, text, images) => via((b) => b.prompt(id, launch, text, images)),
    cancel: (id) => via((b) => b.cancel(id)),
    respond: (id, r, o) => via((b) => b.respond(id, r, o)),
    setMode: (id, m) => via((b) => b.setMode(id, m)),
    setConfig: (id, c, v) => via((b) => b.setConfig(id, c, v)),
    stop: (id) => via((b) => b.stop(id)),
    forget: (id) => via((b) => b.forget(id)),
    live: () => via((b) => b.live()),
    stopAll: () => via((b) => b.stopAll()),
  };
}

/** Deleted sessions a host that is away still has to forget, kept per host. */
export const MAX_PENDING_FORGETS = 500;

/** `ids` with `sessionId` queued (once), the oldest dropped past the cap. Pure. */
export function withQueuedForget(
  ids: readonly string[],
  sessionId: string,
  cap = MAX_PENDING_FORGETS,
): string[] {
  const next = ids.filter((id) => id !== sessionId);
  next.push(sessionId);
  return next.slice(Math.max(0, next.length - cap));
}

/** A host chat's log is read up to this much; past it, its newest part. */
export const REMOTE_LOG_CAP_BYTES = 64 * 1024 * 1024;
/**
 * And at most this many chunks of it (a flood of tiny ones); the bytes
 * collected stop at twice the cap whatever the host says its size is.
 */
export const MAX_REMOTE_LOG_CHUNKS = 1_000_000;

type LogPage = { chunks: StreamChunk[]; next: number | null; size: number };

/**
 * A host chat's whole log, read in pages (`chatReadLog`) until `next` is null - a reply frame
 * never carries more than one
 * page. Past `cap` bytes only the newest `cap` are read, behind a notice
 * saying the rest stays on the host. Pure over `call`.
 */
export async function readPagedChatLog(
  call: <T>(op: ChatCallOp, args: Record<string, unknown>) => Promise<T>,
  sessionId: string,
  label: string,
  cap = REMOTE_LOG_CAP_BYTES,
): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  let page = await call<LogPage>('chatReadLog', { sessionId, offset: 0 });
  if (page.size > cap) {
    out.push({
      type: 'CUSTOM',
      name: 'double0.notice',
      value: { severity: 'info', title: `Earlier messages are on ${label}`, description: null },
      timestamp: Date.now(),
    } as StreamChunk);
    // From the middle of a line: its torn head parses as nothing and is dropped.
    page = await call<LogPage>('chatReadLog', { sessionId, offset: page.size - cap });
  }
  let read = 0;
  // What is collected, measured here: `size` and `next` are the host's word,
  // and a host that lies about them must not grow this past twice the cap.
  let collected = 0;
  const limit = cap * 2;
  for (;;) {
    for (const chunk of page.chunks) {
      collected += JSON.stringify(chunk)?.length ?? 0;
      if (collected > limit || out.length >= MAX_REMOTE_LOG_CHUNKS) {
        out.push({
          type: 'CUSTOM',
          name: 'double0.notice',
          value: {
            severity: 'warning',
            title: `The rest of this chat stays on ${label}`,
            description: 'It sent more than double0 reads of a chat.',
          },
          timestamp: Date.now(),
        } as StreamChunk);
        return out;
      }
      out.push(chunk);
    }
    if (page.next === null) return out;
    // Never loop on a page that did not move (a host answering nonsense).
    if (page.next <= read) return out;
    read = page.next;
    page = await call<LogPage>('chatReadLog', { sessionId, offset: page.next });
  }
}

export type HostChatRouterDeps = {
  /** This machine's chats (the local daemon's, or main's own). */
  local: ChatBackend;
  /** The host a folder lives on (hosts/host-roots.ts › hostOfPathNow), null = this machine. */
  hostOfPath: (cwd: string) => string | null;
  /** The host of a session this router has not seen launch (its row's folder). */
  hostOfSession: (sessionId: string) => Promise<string | null>;
  /** That host's chat channel (host-manager.ts › chatChannel), null for an unknown host. */
  channelFor: (hostId: string) => ChatChannel | null;
  label: (hostId: string) => string;
  /** Hosts connected now whose daemon of this build hosts chats (`chats` cap). */
  chatHosts: () => string[];
  /** A deleted session's forget that could not reach its host - sent on its next connect. */
  queueForget: (hostId: string, sessionId: string) => void;
  log: (message: string) => void;
};

/**
 * Where each chat session's agent runs: a session whose
 * folder is on a remote host goes to that host's daemon (one
 * `DaemonChatBackend` per host, over the host manager's channel), every other
 * one to this machine's backend. Events of every backend merge; `live()`
 * merges this machine and every connected host. The host a session lives on
 * is remembered from its launches and its events; a call that names only the
 * session (cancel, respond, …) looks it up once.
 */
export class HostChatRouter implements ChatBackend {
  private readonly listeners = new Set<(ev: ChatHostEvent) => void>();
  private readonly hosts = new Map<string, { backend: DaemonChatBackend; channel: ChatChannel }>();
  private readonly sessionHost = new Map<string, string | null>();

  constructor(private readonly deps: HostChatRouterDeps) {
    deps.local.onEvent((ev) => this.emit(ev));
  }

  private emit(ev: ChatHostEvent): void {
    for (const l of this.listeners) l(ev);
  }

  onEvent(listener: (ev: ChatHostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * The host's chat backend, made on first use and kept (its channel outlives
   * reconnects); null for a host this machine does not know.
   */
  ensureHost(hostId: string): DaemonChatBackend | null {
    const known = this.hosts.get(hostId);
    if (known) return known.backend;
    const channel = this.deps.channelFor(hostId);
    if (!channel) return null;
    const backend = new DaemonChatBackend(
      channel,
      (m) => this.deps.log(`${this.deps.label(hostId)}: ${m}`),
      () => [],
      hostChatWords(this.deps.label(hostId)),
    );
    backend.onEvent((ev) => {
      this.sessionHost.set(ev.sessionId, hostId);
      this.emit(ev);
    });
    this.hosts.set(hostId, { backend, channel });
    return backend;
  }

  /**
   * A host's daemon attached: every chat this router knows on it reloads
   * from the host's log (`chat-reset`) - a window that opened one while the
   * host was away showed only why it could not.
   */
  announceHost(hostId: string): void {
    for (const [sessionId, h] of this.sessionHost) {
      if (h === hostId) this.emit({ type: 'chat-reset', sessionId });
    }
  }

  /** Remember where a session lives (its row says so - the launch reconcile, a row change). */
  noteSession(sessionId: string, hostId: string | null): void {
    this.sessionHost.set(sessionId, hostId);
  }

  /** The host a session is known to live on: a host id, null = this machine, undefined = unknown. */
  hostOfSessionNow(sessionId: string): string | null | undefined {
    return this.sessionHost.get(sessionId);
  }

  private async hostFor(sessionId: string): Promise<string | null> {
    const known = this.sessionHost.get(sessionId);
    if (known !== undefined) return known;
    const hostId = await this.deps.hostOfSession(sessionId).catch(() => null);
    this.sessionHost.set(sessionId, hostId);
    return hostId;
  }

  /** A host's words for "not reachable" when it has no backend (an unknown host). */
  private backendFor(hostId: string | null): ChatBackend {
    if (!hostId) return this.deps.local;
    return this.ensureHost(hostId) ?? unreachableChatBackend(hostChatWords(hostId).unreachable);
  }

  private viaLaunch(sessionId: string, launch: ChatLaunch): ChatBackend {
    const hostId = this.deps.hostOfPath(launch.cwd);
    this.sessionHost.set(sessionId, hostId);
    return this.backendFor(hostId);
  }

  private async via(sessionId: string): Promise<ChatBackend> {
    return this.backendFor(await this.hostFor(sessionId));
  }

  open(sessionId: string, launch: ChatLaunch): Promise<boolean> {
    return this.viaLaunch(sessionId, launch).open(sessionId, launch);
  }
  prompt(sessionId: string, launch: ChatLaunch, text: string, images: ChatImage[]) {
    return this.viaLaunch(sessionId, launch).prompt(sessionId, launch, text, images);
  }
  async cancel(sessionId: string): Promise<boolean> {
    return (await this.via(sessionId)).cancel(sessionId);
  }
  async respond(sessionId: string, requestId: string, optionId: string | null): Promise<boolean> {
    return (await this.via(sessionId)).respond(sessionId, requestId, optionId);
  }
  async setMode(sessionId: string, modeId: string): Promise<ChatResult> {
    return (await this.via(sessionId)).setMode(sessionId, modeId);
  }
  async setConfig(sessionId: string, configId: string, value: string | boolean) {
    return (await this.via(sessionId)).setConfig(sessionId, configId, value);
  }
  async stop(sessionId: string): Promise<boolean> {
    return (await this.via(sessionId)).stop(sessionId);
  }

  /**
   * The session was deleted: its agent and log go wherever they live. A
   * host that is away (or refuses) gets the forget on its next connect.
   */
  async forget(sessionId: string): Promise<void> {
    const hostId = await this.hostFor(sessionId);
    this.sessionHost.delete(sessionId);
    if (!hostId) return this.deps.local.forget(sessionId);
    const channel = this.hosts.get(hostId)?.channel ?? this.deps.channelFor(hostId);
    if (!channel || !this.deps.chatHosts().includes(hostId)) {
      this.deps.queueForget(hostId, sessionId);
      return;
    }
    try {
      await channel.call('chatForget', { sessionId });
    } catch (err) {
      this.deps.log(`${this.deps.label(hostId)}: chatForget failed: ${String(err)}`);
      this.deps.queueForget(hostId, sessionId);
    }
  }

  /** This machine's live chats and every connected host's. */
  async live(): Promise<Array<{ sessionId: string; status: ChatStatus }>> {
    const lists = await Promise.all([
      this.deps.local.live(),
      ...this.deps.chatHosts().map((h) => this.liveOn(h)),
    ]);
    return lists.flat();
  }

  /** One host's live chats ([] when it cannot be asked). */
  async liveOn(hostId: string): Promise<Array<{ sessionId: string; status: ChatStatus }>> {
    const backend = this.ensureHost(hostId);
    if (!backend) return [];
    const list = await backend.live();
    for (const l of list) this.sessionHost.set(l.sessionId, hostId);
    return list;
  }

  /** This machine's agents only: a stopping quit never ends a host's. */
  stopAll(): Promise<void> {
    return this.deps.local.stopAll();
  }

  /** Settings › Sessions › Stop all for one machine: null = this one. */
  async stopAllOn(hostId: string | null): Promise<void> {
    if (!hostId) return this.deps.local.stopAll();
    await this.ensureHost(hostId)?.stopAll();
  }

  /** A host session's log, read in pages from the host (`chatReadLog`). */
  readLog(hostId: string, sessionId: string): Promise<StreamChunk[]> {
    const channel = this.hosts.get(hostId)?.channel ?? this.deps.channelFor(hostId);
    if (!channel) return Promise.reject(new Error('unknown host'));
    return readPagedChatLog(channel.call, sessionId, this.deps.label(hostId));
  }
}

/** A backend for a host this machine does not know: every call answers it is unreachable. */
function unreachableChatBackend(message: string): ChatBackend {
  return {
    onEvent: () => () => undefined,
    open: async () => false,
    prompt: async () => ({ error: message }),
    cancel: async () => false,
    respond: async () => false,
    setMode: async () => ({ error: message }),
    setConfig: async () => ({ error: message }),
    stop: async () => false,
    forget: async () => undefined,
    live: async () => [],
    stopAll: async () => undefined,
  };
}
