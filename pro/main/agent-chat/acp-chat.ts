/**
 * One chat session's agent: the ACP agent
 * process, the client side of its connection, and the session it hosts.
 *
 * Every observable thing is emitted as AG-UI chunks (`acp-translate.ts`) and
 * appended to the session's chunk log; `onStatus` reports the session status
 * main writes to the row. The process is started lazily (first open / first
 * prompt) and restarted on the next prompt after it exits. Permission requests
 * block the agent until `respondPermission` answers them - a real pause, the
 * same process continues.
 *
 * The transport is injected (`connect`) so tests drive a real ACP agent
 * in-process; production spawns the session's command through the shell.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import type {
  ClientConnection,
  PromptRequest,
  InitializeResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  Stream,
} from '@agentclientprotocol/sdk/unstable';
import type { StreamChunk } from '@tanstack/ai';
import { AcpTranslator, type ChatImage } from './acp-translate';
import { splitEnvPrefix } from './launch-env';
import type { ChatLog } from './chat-log';

// Core vocabulary.
import type { ChatStatus } from '../../daemon/chat-host-api';
export type { ChatStatus };

export type AgentTransport = {
  stream: Stream;
  /** Resolves when the agent process is gone. */
  exited: Promise<{ code: number | null; signal: string | null }>;
  kill: () => void;
  /** The last bytes the agent wrote to stderr - the best clue when it fails to start. */
  stderrTail: () => string;
};

export type AcpChatOptions = {
  sessionId: string;
  command: string;
  cwd: string;
  log: ChatLog;
  /** Environment for the agent process (the user's login PATH etc.). */
  env: () => Promise<NodeJS.ProcessEnv>;
  /** Every chunk, after it was appended to the log - fan out to windows. */
  emit: (chunks: StreamChunk[]) => void;
  /** The session status changed (written to the row by the owner). */
  onStatus: (status: ChatStatus) => void;
  /** Test seam; defaults to spawning `command` through the shell in `cwd`. */
  connect?: (command: string, cwd: string, env: NodeJS.ProcessEnv) => AgentTransport;
  genId?: () => string;
  /**
   * How long `initialize` and opening the session may each take. A first
   * `npx` launch downloads the agent, so it is generous; a command that is
   * not an ACP agent (`opencode` without `acp`) never answers at all.
   */
  startTimeoutMs?: number;
};

/** Default `startTimeoutMs`. */
export const START_TIMEOUT_MS = 180_000;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

type AcpSdk = typeof import('@agentclientprotocol/sdk/unstable');
let acpSdk: Promise<AcpSdk> | null = null;

/**
 * The ACP SDK, loaded on the first chat rather than at app start: main
 * imports this module at boot, and evaluating the SDK there cost ~65 ms of
 * every launch, chat or not.
 */
function loadAcpSdk(): Promise<AcpSdk> {
  return (acpSdk ??= import('@agentclientprotocol/sdk/unstable'));
}

/** Spawn the agent command through the shell, in its own process group (POSIX). */
export function spawnAgentTransport(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  ndJsonStream: AcpSdk['ndJsonStream'],
): AgentTransport {
  const posix = process.platform !== 'win32';
  // cmd.exe does not apply `NAME=value cmd` assignments: on Windows they are
  // moved into the env (sh does it itself on POSIX).
  const launch = posix ? { command, env: {} } : splitEnvPrefix(command, env);
  const child = spawn(launch.command, {
    cwd,
    env: { ...env, ...launch.env },
    shell: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    // Its own group, so stopping it also stops what the shell started (`npx`
    // runs the agent as a grandchild).
    detached: posix,
    windowsHide: true,
  });
  let tail = '';
  child.stderr?.on('data', (d: Buffer) => {
    tail = (tail + d.toString('utf8')).slice(-4000);
  });
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', (error) => {
      tail = (tail + `\n${error.message}`).slice(-4000);
      resolve({ code: null, signal: null });
    });
  });
  const stream = ndJsonStream(
    Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
  );
  return {
    stream,
    exited,
    stderrTail: () => tail,
    kill: () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        if (posix && child.pid) {
          const group = -child.pid;
          process.kill(group, 'SIGTERM');
          // An agent that ignores SIGTERM (or a grandchild of `npx`) is not
          // left running: what is left of the group goes hard after a grace
          // (review, 2026-10-06).
          setTimeout(() => {
            try {
              process.kill(group, 'SIGKILL');
            } catch {
              // The group is gone already.
            }
          }, KILL_GRACE_MS).unref();
        }
        // Windows has no process groups: end the tree (cmd.exe → npx → node).
        else if (child.pid) {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          }).on('error', () => child.kill());
        } else child.kill();
      } catch {
        child.kill();
      }
    },
  };
}

/** How long a stopped agent gets to exit on SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 3000;

type Pending = {
  resolve: (response: RequestPermissionResponse) => void;
};

/**
 * An error's message for the chat's error banner. A JSON-RPC error from the
 * agent often says only "Internal error" and carries the real reason in
 * `data` (`{ details }` / `{ message }`) - that reason is what the user needs.
 */
export function errorText(error: unknown): string {
  if (!error || typeof error !== 'object') return String(error);
  const e = error as { message?: unknown; data?: unknown };
  const message = typeof e.message === 'string' ? e.message : String(error);
  const data = e.data && typeof e.data === 'object' ? (e.data as Record<string, unknown>) : null;
  const detail =
    typeof e.data === 'string'
      ? e.data
      : typeof data?.details === 'string'
        ? data.details
        : typeof data?.message === 'string'
          ? data.message
          : null;
  return detail && !message.includes(detail) ? `${message}: ${detail}` : message;
}

export class AcpChat {
  private readonly opts: AcpChatOptions;
  private readonly genId: () => string;
  private readonly translator: AcpTranslator;
  private transport: AgentTransport | null = null;
  private connection: ClientConnection | null = null;
  private acpSessionId: string | null = null;
  private starting: Promise<void> | null = null;
  /** Updates are dropped while `session/load` replays history we already logged. */
  private replaying = false;
  private turn: Promise<void> | null = null;
  /** A prompt is waiting for the agent to start - a second one must not slip past the turn check. */
  private promptStarting = false;
  /**
   * Updates that arrive while the session is being opened (before its id is
   * known - some agents send commands / mode right with the response), replayed
   * once it is. null outside `connect`.
   */
  private early: SessionNotification[] | null = null;
  private readonly pending = new Map<string, Pending>();
  private status: ChatStatus = 'idle';
  private disposed = false;
  /** The agent advertised `promptCapabilities.image` (initialize). */
  private acceptsImages = false;

  constructor(opts: AcpChatOptions) {
    this.opts = opts;
    this.genId = opts.genId ?? randomUUID;
    this.translator = new AcpTranslator({ threadId: opts.sessionId, genId: this.genId });
  }

  get running(): boolean {
    return this.connection !== null;
  }

  /** An agent process exists (starting, connected, or mid-turn). */
  get alive(): boolean {
    return this.transport !== null;
  }

  /** Connect (idempotent). Failures are reported in the stream, never thrown. */
  start(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.starting ??= this.connect().finally(() => {
      // A failed start can be retried by the next prompt.
      if (!this.connection) this.starting = null;
    });
    return this.starting;
  }

  /**
   * Send a user prompt (with optional pasted images). Starts the agent if
   * needed; rejects while a turn is in flight, and images for an agent that
   * did not advertise `promptCapabilities.image`.
   */
  async prompt(text: string, images: ChatImage[] = []): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed && images.length === 0) return;
    if (this.turn || this.promptStarting)
      throw new Error('The agent is still working - stop it or wait for it to finish.');
    if (this.disposed) throw new Error('The agent is not running.');
    this.promptStarting = true;
    try {
      await this.start();
    } finally {
      this.promptStarting = false;
    }
    const connection = this.connection;
    const sessionId = this.acpSessionId;
    if (!connection || !sessionId) {
      throw new Error('The agent is not running.');
    }
    if (images.length > 0 && !this.acceptsImages) {
      throw new Error("This agent doesn't accept images.");
    }
    this.out(this.translator.beginTurn(trimmed, images));
    // The prompt request of an agent that died may never settle; `onExit`
    // ends the turn instead, and a late settle of THIS request then changes
    // nothing (another turn may be running by then).
    const request: PromptRequest = {
      sessionId,
      prompt: [
        ...images.map((img) => ({
          type: 'image' as const,
          mimeType: img.mimeType,
          data: img.data,
        })),
        ...(trimmed ? [{ type: 'text' as const, text: trimmed }] : []),
      ],
    };
    const turn: Promise<void> = connection.agent
      .request('session/prompt', request)
      .then((res) => {
        if (this.turn === turn)
          this.out(this.translator.endTurn(res.stopReason, res.usage ?? null));
      })
      .catch((error: unknown) => {
        if (this.turn === turn && this.translator.inTurn) {
          this.out(this.translator.failTurn(errorText(error)));
        }
      })
      .finally(() => {
        if (this.turn !== turn) return;
        this.turn = null;
        this.cancelPending();
        this.setStatus();
      });
    this.turn = turn;
    this.setStatus();
  }

  /** Stop the current turn (ACP `session/cancel`); open permission requests answer `cancelled`. */
  async cancel(): Promise<void> {
    this.cancelPending();
    const { connection, acpSessionId } = this;
    if (connection && acpSessionId && this.turn) {
      await connection.agent
        .notify('session/cancel', { sessionId: acpSessionId })
        .catch(() => undefined);
    }
  }

  /** Answer an open permission request with one of its options (null = cancel it). */
  respondPermission(requestId: string, optionId: string | null): boolean {
    const pending = this.pending.get(requestId);
    if (!pending) return false;
    this.pending.delete(requestId);
    pending.resolve(
      optionId === null
        ? { outcome: { outcome: 'cancelled' } }
        : { outcome: { outcome: 'selected', optionId } },
    );
    this.out([
      this.translator.custom('double0.permission-resolved', {
        requestId,
        optionId,
        cancelled: optionId === null,
      }),
    ]);
    this.setStatus();
    return true;
  }

  async setMode(modeId: string): Promise<void> {
    const { connection, acpSessionId } = this;
    if (!connection || !acpSessionId) throw new Error('The agent is not running.');
    await connection.agent.request('session/set_mode', { sessionId: acpSessionId, modeId });
    // Agents also announce it with current_mode_update; emitting here keeps the
    // picker right for the ones that only answer the request.
    this.out([this.translator.custom('double0.mode', { currentModeId: modeId })]);
  }

  /**
   * Change a session config option (model, effort, ... - ACP
   * `session/set_config_option`); the agent answers with the full new set.
   */
  async setConfigOption(configId: string, value: string | boolean): Promise<void> {
    const { connection, acpSessionId } = this;
    if (!connection || !acpSessionId) throw new Error('The agent is not running.');
    const res = await connection.agent.request(
      'session/set_config_option',
      typeof value === 'boolean'
        ? { sessionId: acpSessionId, configId, type: 'boolean', value }
        : { sessionId: acpSessionId, configId, value },
    );
    this.out([this.translator.custom('double0.config', { configOptions: res.configOptions })]);
  }

  /**
   * Stop the agent process for good. `announce` (chat:stop - the command was
   * edited) closes a running turn and tells every window the agent stopped, so
   * they don't keep showing a live agent; a delete or an app quit says
   * nothing - nothing may be written for a deleted session, and on quit the
   * next start closes the log (`danglingRunCloser`) and resets the status
   * (`resetChatSessionStatuses`). Safe while still starting: `connect` checks
   * `disposed` after every await and kills what it spawned.
   */
  dispose({ announce = false }: { announce?: boolean } = {}): void {
    if (this.disposed) return;
    if (announce) {
      this.cancelPending();
      this.turn = null;
      if (this.translator.inTurn) this.out(this.translator.failTurn('Stopped.'));
      this.out([
        this.translator.custom('double0.exit', { code: null, signal: null, stopped: true }),
      ]);
      this.setStatus();
    }
    this.disposed = true;
    // The agent gets its answers (it is being killed anyway); no more output.
    for (const p of this.pending.values()) p.resolve({ outcome: { outcome: 'cancelled' } });
    this.pending.clear();
    this.transport?.kill();
  }

  // --- internals -------------------------------------------------------------

  private out(chunks: StreamChunk[]): void {
    if (this.disposed || chunks.length === 0) return;
    void this.opts.log.append(chunks);
    this.opts.emit(chunks);
  }

  private setStatus(): void {
    if (this.disposed) return;
    const next: ChatStatus = this.pending.size > 0 ? 'needs-input' : this.turn ? 'active' : 'idle';
    if (next === this.status) return;
    this.status = next;
    this.opts.onStatus(next);
  }

  private cancelPending(): void {
    for (const id of [...this.pending.keys()]) this.respondPermission(id, null);
  }

  private onUpdate(params: SessionNotification): void {
    if (this.replaying) return;
    if (!this.connection) {
      this.early?.push(params);
      return;
    }
    if (params.sessionId !== this.acpSessionId) return;
    this.emitUpdate(params);
  }

  /**
   * Translate one update. Content arriving with no turn in flight (a trailing
   * chunk after the prompt answered) gets a run of its own that is closed at
   * once - left open, the chat would read "Working" until the next prompt.
   */
  private emitUpdate(params: SessionNotification): void {
    this.out(this.translator.update(params.update));
    if (!this.turn && this.translator.inTurn) this.out(this.translator.closeRun());
  }

  private onPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    // The request usually carries the tool's real input - merge it into the tool card first.
    this.out(this.translator.update({ sessionUpdate: 'tool_call_update', ...params.toolCall }));
    const requestId = this.genId();
    const response = new Promise<RequestPermissionResponse>((resolve) => {
      this.pending.set(requestId, { resolve });
    });
    this.out([
      this.translator.custom('double0.permission', {
        requestId,
        toolCallId: params.toolCall.toolCallId,
        title: params.toolCall.title ?? null,
        options: params.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
      }),
    ]);
    this.setStatus();
    return response;
  }

  private async connect(): Promise<void> {
    const { opts } = this;
    this.out([this.translator.custom('double0.starting', { command: opts.command })]);
    this.early = [];
    let transport: AgentTransport;
    let sdk: AcpSdk;
    try {
      sdk = await loadAcpSdk();
      const env = await opts.env();
      if (this.disposed) return;
      transport = opts.connect
        ? opts.connect(opts.command, opts.cwd, env)
        : spawnAgentTransport(opts.command, opts.cwd, env, sdk.ndJsonStream);
    } catch (error) {
      this.fail(`Couldn't start the agent: ${errorText(error)}`);
      return;
    }
    this.transport = transport;
    const connection = sdk
      .client()
      .onRequest('session/request_permission', ({ params }) => this.onPermission(params))
      .onNotification('session/update', ({ params }) => this.onUpdate(params))
      .connect(transport.stream);

    let init: InitializeResponse;
    try {
      init = await Promise.race([
        withTimeout(
          connection.agent.request('initialize', {
            protocolVersion: sdk.PROTOCOL_VERSION,
            clientInfo: { name: 'double0', version: '1' },
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
          }),
          opts.startTimeoutMs ?? START_TIMEOUT_MS,
          'The agent did not answer. Is this an ACP agent command (for example `opencode acp`, not `opencode`)?',
        ),
        transport.exited.then(() => {
          throw new Error('the agent exited during startup');
        }),
      ]);
    } catch (error) {
      this.abandon(transport);
      this.fail(this.startFailure(errorText(error), transport));
      return;
    }
    if (this.disposed) {
      this.abandon(transport);
      return;
    }
    this.acceptsImages = init.agentCapabilities?.promptCapabilities?.image === true;
    this.out([
      this.translator.custom('double0.agent', {
        name: init.agentInfo?.name ?? opts.command.split(/\s+/)[0] ?? 'agent',
        title: init.agentInfo?.title ?? null,
        version: init.agentInfo?.version ?? null,
        loadSession: init.agentCapabilities?.loadSession === true,
        images: this.acceptsImages,
      }),
    ]);

    try {
      const session = await withTimeout(
        this.openSession(connection, init),
        opts.startTimeoutMs ?? START_TIMEOUT_MS,
        'The agent did not open a session in time.',
      );
      if (this.disposed) {
        this.abandon(transport);
        return;
      }
      this.connection = connection;
      this.acpSessionId = session.sessionId;
      await opts.log.writeMeta({ acpSessionId: session.sessionId });
      this.out([
        this.translator.custom('double0.session', {
          acpSessionId: session.sessionId,
          resumed: session.resumed,
          modes: session.modes ?? null,
          configOptions: session.configOptions ?? null,
        }),
      ]);
      const early = this.early ?? [];
      this.early = null;
      for (const params of early) {
        if (params.sessionId === session.sessionId) this.emitUpdate(params);
      }
    } catch (error) {
      this.abandon(transport);
      this.fail(this.startFailure(errorText(error), transport));
      return;
    }

    void transport.exited.then(({ code, signal }) => this.onExit(transport, code, signal));
  }

  /**
   * Continue the ACP session this chat had (meta.json) when the agent can:
   * `session/resume` restores it silently; `session/load` replays the history,
   * which we already have in the log, so those updates are dropped. Anything
   * failing falls back to a fresh session - the log still shows the old turns,
   * the agent just won't remember them.
   */
  private async openSession(
    connection: ClientConnection,
    init: InitializeResponse,
  ): Promise<{
    sessionId: string;
    resumed: boolean;
    modes?: unknown;
    configOptions?: unknown;
  }> {
    const { cwd, log } = this.opts;
    const previous = (await log.readMeta()).acpSessionId;
    const caps = init.agentCapabilities;
    if (previous && caps?.sessionCapabilities?.resume) {
      try {
        const res = await connection.agent.request('session/resume', {
          sessionId: previous,
          cwd,
          mcpServers: [],
        });
        return { sessionId: previous, resumed: true, ...res };
      } catch {
        // fall through
      }
    }
    if (previous && caps?.loadSession) {
      this.acpSessionId = previous;
      this.replaying = true;
      try {
        const res = await connection.agent.request('session/load', {
          sessionId: previous,
          cwd,
          mcpServers: [],
        });
        return { sessionId: previous, resumed: true, ...res };
      } catch {
        // fall through - and forget the stale id, so nothing routes to it.
        this.acpSessionId = null;
      } finally {
        this.replaying = false;
      }
    }
    const res = await connection.agent.request('session/new', { cwd, mcpServers: [] });
    return { ...res, resumed: false };
  }

  /** A start that went nowhere: kill the process and forget it (it no longer counts as alive). */
  private abandon(transport: AgentTransport): void {
    transport.kill();
    if (this.transport === transport) this.transport = null;
  }

  private startFailure(message: string, transport: AgentTransport): string {
    const tail = transport.stderrTail().trim().split('\n').slice(-6).join('\n');
    return tail ? `${message}\n\n${tail}` : message;
  }

  private fail(message: string): void {
    this.out([this.translator.custom('double0.error', { message })]);
  }

  private onExit(transport: AgentTransport, code: number | null, signal: string | null): void {
    if (this.transport !== transport) return;
    this.transport = null;
    this.connection = null;
    this.starting = null;
    this.cancelPending();
    this.turn = null;
    if (this.translator.inTurn) {
      this.out(this.translator.failTurn(this.startFailure('The agent exited.', transport)));
    }
    if (!this.disposed) this.out([this.translator.custom('double0.exit', { code, signal })]);
    this.setStatus();
  }
}
