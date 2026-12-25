import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { DaemonBackend, reconnectBackoffMs } from '../../../src/main/daemon/daemon-backend';
import { socketFileName } from '../../../src/main/daemon/daemon-paths';
import { PROTOCOL_VERSION } from '../../../src/main/daemon/protocol';
import type { HostDirListing } from '../../daemon/remote-fs';
import type { HostRouter } from './host-router';
import {
  bridgeArgv,
  interactiveArgv,
  isForwardPath,
  masterExitArgv,
  shellLine,
  type SshFailure,
  type SshTarget,
} from './ssh-argv';
import { BridgeError, openBridge } from './ssh-bridge';
import { localAgentSocket } from './local-agent';
import {
  HostRunError,
  ensureRuntime,
  removeAllFiles,
  removeRuntimeFiles,
  runtimeSource,
  sshHostShell,
  startRemoteDaemon,
  type HostShell,
  type RuntimeSource,
} from './runtime-install';
import { hostPlatform, remoteLayout } from './runtime-layout';
import { installedNodeProblem } from './node-pins';
import type { HostConfig, HostFacts, HostState, HostStatus } from './host-config';
import type { HostRuntime } from '../../../src/main/host-runtime';
import type { ForwardChannel } from './port-forward';
import type { ChatCallOp, ChatChannel } from '../agent-chat/chat-backend';
import { stopChatsOnOtherBuild } from '../agent-chat/chat-daemons';
import type { ChatHostEvent } from '../agent-chat/chat-host';
import {
  liveSessionManifests,
  publishSessionManifest,
  removeSessionManifest,
  type SessionManifest,
} from './session-manifests';
import type { CallOp, CastOp, DaemonCap, HostOpEvent } from '../../../src/main/daemon/protocol';
import {
  HostDownError,
  createRemoteRuntime,
  newTransferId,
  sendTransfer,
  unreachableRuntime,
  type HostOpsChannel,
} from './remote-runtime';

/**
 * Every remote host's connection:
 * the runtime check (and push), the daemon start, a patient
 * `DaemonBackend` over ssh bridges attached to the router, the state Settings
 * › Hosts shows, the retries with backoff and the login tab when ssh needs
 * the user. Electron-free - hosts-ipc.ts wires it to IPC and the windows, the
 * live check drives it from a plain node script.
 *
 * Rules:
 * - A host is connected (the router sends it spawns) only while its own
 *   build's bridge holds a welcome.
 * - On every connect the app's runtime is ensured first: a host lacking this
 *   build gets it pushed, its daemon started beside the older one, which
 *   drains.
 * - `auth` asks for the login tab once per failure and waits for it;
 *   `unreachable` / `unknown` retry with backoff (1, 2, 4 … 60 s) while the
 *   host has routed terminals, and for ten minutes when it has none.
 */
export type HostManagerDeps = {
  router: HostRouter;
  appVersion: string;
  /** The runtime folder this build ships (`out/main/remote`), or null when absent. */
  runtimeDir: () => string | null;
  sshPath: string;
  /**
   * The login tab's command line for this machine's shell (ssh-argv.ts ›
   * loginShellLine); default: a POSIX shell's (`shellLine`).
   */
  loginLine?: (file: string, argv: string[]) => string;
  /** The ControlPath (POSIX), null on Windows. */
  controlPath: string | null;
  /** Make sure the ControlPath folder exists and is ours (daemon-launcher.ts › ensureSocketDir). */
  prepareControlDir?: () => void;
  readFacts?: (hostId: string) => HostFacts | null;
  /** The host's own key file (host-keys.ts), null for the user's ssh setup. */
  identityFile?: (hostId: string) => string | null;
  /** That key asks for a passphrase - the one prompt the login tab is for then. */
  identityHasPassphrase?: (hostId: string) => boolean;
  writeFacts?: (hostId: string, facts: HostFacts | null) => void;
  onChange: (statuses: HostStatus[]) => void;
  /** ssh needs the user (password, passphrase, host key): show the login tab. */
  onLoginNeeded: (hostId: string) => void;
  log: (message: string) => void;
  spawnImpl?: typeof spawn;
  download?: (url: string) => Promise<Buffer>;
  now?: () => number;
  backoffMs?: (attempt: number) => number;
  /** Connect + hello budget (20 s). */
  bridgeTimeoutMs?: number;
  pingIntervalMs?: number;
  /** How long an idle host (nothing routed) keeps retrying. */
  idleRetryMs?: number;
  /** The ssh steps themselves - tests replace them; production uses the real ones. */
  ops?: Partial<HostOps>;
  /**
   * This machine's ssh agent socket - what a host with Forward SSH agent on
   * reaches. Default: the agent ssh itself uses for that host
   * (`IdentityAgent`, else `SSH_AUTH_SOCK` - local-agent.ts).
   */
  agentSocket?: (host: SshTarget) => string | undefined | Promise<string | undefined>;
  /**
   * A host's daemon answered with the terminals it holds - the per-host stale
   * sweep runs over that list (crash-recovery.ts per host).
   */
  onHostReady?: (hostId: string, liveIds: string[]) => void;
  /** A host left the store (its forwards close - port-forward.ts). */
  onHostRemoved?: (hostId: string) => void;
  /**
   * Remove runtime / Remove everything stopped the host's daemon:
   * every forward to it closes too - a "Forward a port…" listener held by the
   * user would otherwise outlive the runtime it streams through.
   */
  onHostRuntimeRemoved?: (hostId: string) => void;
};

/** The ssh-facing steps of a connect (runtime-install.ts, ssh-bridge.ts). */
export type HostOps = {
  ensureRuntime: typeof ensureRuntime;
  startRemoteDaemon: typeof startRemoteDaemon;
  openBridge: typeof openBridge;
  removeRuntimeFiles: typeof removeRuntimeFiles;
  removeAllFiles: typeof removeAllFiles;
};

type Entry = {
  config: HostConfig;
  status: HostStatus;
  backend: DaemonBackend | null;
  attempt: Promise<HostStatus> | null;
  retryTimer: NodeJS.Timeout | null;
  retries: number;
  /** When the current run of failed attempts began (the idle cut-off). */
  failingSince: number | null;
  /** A login tab was asked for and not answered yet. */
  loginAsked: boolean;
  /** The attempt in flight follows a login tab that got through (`connect({ afterLogin })`). */
  afterLogin: boolean;
  removed: boolean;
  /**
   * Disconnected from Settings › Hosts: no background wake (a project on
   * the host, a retry) connects it again - only Connect, or a terminal
   * opened there.
   */
  heldOff: boolean;
  /** The host's agent folder (from `start`) - the `-R` target's parent. */
  agentDir: string | null;
  /** The server refused our `-R`: bridges go without it until the switch is toggled. */
  forwardRefused: boolean;
  /** Listeners of this host's op channel - kept across backends (reconnects). */
  opListeners: Set<(ev: HostOpEvent) => void>;
  connectedListeners: Set<() => void>;
  disconnectedListeners: Set<() => void>;
  /** This host's chat events and its daemon's loss, kept across backends. */
  chatListeners: Set<(ev: ChatHostEvent) => void>;
  chatLostListeners: Set<() => void>;
  runtime: HostRuntime | null;
  /** `~/.double0` there, asked once per connection. */
  root: Promise<string> | null;
};

export const IDLE_RETRY_MS = 10 * 60 * 1000;
/**
 * How long a host call waits for a connect attempt already in flight (the
 * first connect of a launch, a manual reconnect) before it answers EHOSTDOWN.
 * A relaunch restores the explorer and the editors while the host is still
 * connecting: answered at once, every one of them read "Host is unreachable"
 * for a host that was up a few seconds later.
 */
export const CONNECTING_WAIT_MS = 10_000;

export class HostManager {
  private readonly hosts = new Map<string, Entry>();
  private closed = false;
  /** Every host's op events, with the host (the usage captures, search's tree changes). */
  private readonly allOpListeners = new Set<(hostId: string, ev: HostOpEvent) => void>();
  /** A host's daemon of this build attached (first connect and every reconnect). */
  private readonly attachedListeners = new Set<(hostId: string) => void>();

  private readonly ops: HostOps;

  /** Read at every argv: a key saved or removed applies from the next run. */
  private target(c: HostConfig): SshTarget {
    return { target: c.target, port: c.port, identityFile: this.deps.identityFile?.(c.id) ?? null };
  }

  constructor(private readonly deps: HostManagerDeps) {
    this.ops = {
      ensureRuntime,
      startRemoteDaemon,
      openBridge,
      removeRuntimeFiles,
      removeAllFiles,
      ...deps.ops,
    };
    // A tab or a session opened on a host that stopped retrying (the idle
    // cut-off, or never connected this launch) wakes it up.
    deps.router.onParked((hostId) => this.wake(hostId, { use: true }));
  }

  /**
   * The ControlPath to use now, or null. The folder sits at a predictable
   * name in a world-writable `/tmp`: one that is a symlink, another user's or
   * open to others is NEVER used - a master someone else bound there would
   * answer as the host. Without it the run simply has no master.
   */
  private controlPath(): string | null {
    if (!this.deps.controlPath) return null;
    try {
      this.deps.prepareControlDir?.();
      return this.deps.controlPath;
    } catch (err) {
      this.deps.log(
        `ssh control folder refused, connecting without a shared master: ${String(err)}`,
      );
      return null;
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  statuses(): HostStatus[] {
    return [...this.hosts.values()].map((e) => e.status);
  }

  status(hostId: string): HostStatus | null {
    return this.hosts.get(hostId)?.status ?? null;
  }

  private changed(): void {
    this.deps.onChange(this.statuses());
  }

  private setState(e: Entry, state: HostState, patch: Partial<HostStatus> = {}): void {
    const since =
      state === 'unreachable'
        ? e.status.state === 'unreachable'
          ? e.status.since
          : this.now()
        : null;
    e.status = {
      ...e.status,
      message: state === 'connected' ? null : e.status.message,
      ...patch,
      state,
      since: patch.since !== undefined ? patch.since : since,
    };
    this.changed();
  }

  /**
   * The hosts the renderer's store holds. New ones are added idle, changed
   * targets reconnect, removed ones are let go (their terminals keep running
   * on the host).
   */
  sync(configs: HostConfig[]): void {
    const seen = new Set<string>();
    for (const config of configs) {
      seen.add(config.id);
      const e = this.hosts.get(config.id);
      if (!e) {
        this.hosts.set(config.id, {
          config,
          status: {
            id: config.id,
            state: 'idle',
            message: null,
            details: null,
            facts: this.deps.readFacts?.(config.id) ?? null,
            since: null,
          },
          backend: null,
          attempt: null,
          retryTimer: null,
          retries: 0,
          failingSince: null,
          loginAsked: false,
          afterLogin: false,
          removed: false,
          heldOff: false,
          agentDir: null,
          forwardRefused: false,
          opListeners: new Set(),
          connectedListeners: new Set(),
          disconnectedListeners: new Set(),
          chatListeners: new Set(),
          chatLostListeners: new Set(),
          runtime: null,
          root: null,
        });
        continue;
      }
      // The Node switch applies on the next connect (the copy says so); only
      // a different machine is worth dropping a live connection for.
      const moved = e.config.target !== config.target || e.config.port !== config.port;
      // Forward SSH agent applies NOW: the forward lives and dies
      // with its bridge run (no master holds it), so a change reconnects - and
      // OFF first tells the daemon, which unlinks the socket and its symlink.
      const forwardChanged = e.config.forwardAgent !== config.forwardAgent;
      // Turning the switch off and on again asks the server once more.
      if (forwardChanged) e.forwardRefused = false;
      const wasForwarding = e.config.forwardAgent;
      e.config = config;
      if ((moved || forwardChanged) && e.status.state !== 'idle') {
        const backend = e.backend;
        const revoke =
          forwardChanged && wasForwarding && backend
            ? backend.callCurrent('forwardAgent', { live: false }).catch(() => undefined)
            : Promise.resolve();
        void revoke.then(() => {
          if (e.removed || e.config !== config) return;
          this.dropBackend(e);
          void this.connect(config.id);
        });
        if (forwardChanged) this.setAgentForward(e, 'off');
      }
    }
    for (const id of [...this.hosts.keys()])
      if (!seen.has(id)) void this.remove(id, { forget: false });
    this.changed();
  }

  /**
   * Connect every listed host that is not trying already (the hosts remote
   * projects live on): idle ones, and unreachable ones that stopped retrying.
   */
  ensureConnected(hostIds: Iterable<string>): void {
    for (const id of hostIds) this.wake(id);
  }

  /**
   * Start a host that is neither connected nor trying (no attempt, no retry
   * timer). A host the user disconnected wakes only for a use (a terminal
   * opened there), never for a project merely listing it.
   */
  private wake(hostId: string, opts: { use?: boolean } = {}): void {
    const e = this.hosts.get(hostId);
    if (!e || e.removed || this.closed || e.attempt || e.retryTimer) return;
    if (e.heldOff && !opts.use) return;
    if (e.status.state !== 'idle' && e.status.state !== 'unreachable') return;
    e.retries = 0;
    e.failingSince = null;
    void this.connect(hostId);
  }

  /**
   * Connect (or reconnect at once) one host. Resolves with its status once
   * the attempt settled - connected, or why not.
   */
  connect(hostId: string, opts: { afterLogin?: boolean } = {}): Promise<HostStatus> {
    const e = this.hosts.get(hostId);
    if (!e) return Promise.reject(new Error('unknown host'));
    if (e.attempt) {
      // An attempt that started before the login tab got through says
      // nothing about the sign-in: try once more after it unless it made it.
      if (!opts.afterLogin) return e.attempt;
      return e.attempt.then((s) => (s.state === 'connected' ? s : this.connect(hostId, opts)));
    }
    if (e.retryTimer) {
      clearTimeout(e.retryTimer);
      e.retryTimer = null;
    }
    e.afterLogin = opts.afterLogin === true;
    e.heldOff = false;
    e.attempt = this.attempt(e).finally(() => {
      e.attempt = null;
      e.afterLogin = false;
    });
    return e.attempt;
  }

  private shell(e: Entry, controlPath: string | null): HostShell {
    return sshHostShell({
      sshPath: this.deps.sshPath,
      host: this.target(e.config),
      controlPath,
      spawnImpl: this.deps.spawnImpl,
    });
  }

  private async attempt(e: Entry): Promise<HostStatus> {
    if (e.removed || this.closed) return e.status;
    this.setState(e, e.status.state === 'unreachable' ? 'unreachable' : 'connecting');
    const controlPath = this.controlPath();
    const dir = this.deps.runtimeDir();
    let source: RuntimeSource;
    try {
      if (!dir) throw new Error('missing');
      source = runtimeSource(dir, this.deps.appVersion);
    } catch {
      this.setState(e, 'error', { message: 'This build has no remote runtime' });
      return e.status;
    }
    const shell = this.shell(e, controlPath);
    let build: string;
    let sockets: string[];
    try {
      const result = await this.ops.ensureRuntime({
        shell,
        source,
        appVersion: this.deps.appVersion,
        useInstalledNode: e.config.useInstalledNode,
        download: this.deps.download,
        onProgress: (step) => {
          if (step !== 'probe' && e.status.state !== 'installing') this.setState(e, 'installing');
        },
        now: this.deps.now,
      });
      build = result.build;
      const facts: HostFacts = {
        platform: hostPlatform(result.probe.os, result.probe.machine),
        libc: result.probe.libc,
        home: result.probe.home,
        node: result.nodeVersion,
        nodeSource: result.nodeSource,
        build,
        installedNodeProblem: e.config.useInstalledNode
          ? installedNodeProblem(result.probe.node, result.probe.nodeAbi)
          : null,
        lastConnectAt: this.now(),
      };
      e.status = { ...e.status, facts };
      this.deps.writeFacts?.(e.config.id, facts);
      const started = await this.ops.startRemoteDaemon(shell, build);
      sockets = started.sockets;
      e.agentDir = started.agentDir ?? null;
    } catch (err) {
      return this.failed(e, err, controlPath);
    }
    if (e.removed || this.closed) return e.status;

    // A fresh backend: the old one (a patient loop, a failed boot) goes.
    this.dropBackend(e);
    const ownSocket = socketFileName(PROTOCOL_VERSION, build);
    const host = this.target(e.config);
    let backend: DaemonBackend | null = null;
    backend = new DaemonBackend({
      buildId: build,
      // An older build's daemon there still running chats stops them.
      onAttach: stopChatsOnOtherBuild,
      // A socket's "path" is its file name on the host: the bridge names it.
      socketPathFor: (v, b) => socketFileName(v, b),
      listSocketNames: () => sockets,
      connect: async (name) => {
        const own = name === ownSocket;
        // Forward SSH agent: this build's bridge only, a fresh
        // socket name per run (a stale file would refuse the bind).
        const agentName = own ? this.agentSockName(e) : null;
        const agentSock = agentName
          ? await (this.deps.agentSocket
              ? this.deps.agentSocket(host)
              : localAgentSocket(this.deps.sshPath, host))
          : undefined;
        // Only a socket path `-R` can carry: a Windows agent is a named pipe
        // (`SSH_AUTH_SOCK=\\.\pipe\…`), and building the argv with one threw
        // on every connect - the host never came up. No forward instead.
        const localSock = agentSock && isForwardPath(agentSock) ? agentSock : undefined;
        try {
          const bridge = await this.ops.openBridge({
            sshPath: this.deps.sshPath,
            argv: bridgeArgv(host, build, {
              controlPath,
              ...(own ? {} : { socketName: name }),
              ...(agentName && localSock
                ? { agentForward: { remoteSock: `${e.agentDir}/${agentName}`, localSock } }
                : {}),
            }),
            appVersion: this.deps.appVersion,
            buildId: build,
            // The client's socketPath IS this label, and DaemonBackend keys
            // and reconnects by it: it must be the socket's file name.
            label: name,
            timeoutMs: this.deps.bridgeTimeoutMs,
            pingIntervalMs: this.deps.pingIntervalMs,
            spawnImpl: this.deps.spawnImpl,
            log: this.deps.log,
          });
          if (own && e.backend === backend && !e.removed) {
            this.deps.router.setHostOnline(e.config.id, true);
            e.retries = 0;
            e.failingSince = null;
            e.loginAsked = false;
            this.setState(e, 'connected', { details: null });
            if (agentName && localSock) {
              void bridge.client
                .call<{ live: boolean }>('forwardAgent', { live: true, name: agentName })
                .then((r) => this.setAgentForward(e, r.live ? 'live' : 'off'))
                .catch(() => this.setAgentForward(e, 'off'));
            } else this.setAgentForward(e, e.forwardRefused ? 'refused' : 'off');
            bridge.client.onClose(() => {
              for (const l of e.disconnectedListeners) l();
              if (e.backend !== backend || e.removed || this.closed) return;
              this.deps.log(
                `${e.config.label}: bridge closed - ${bridge.stderr().trim().split('\n').pop() ?? ''}`,
              );
              this.deps.router.setHostOnline(e.config.id, false);
              this.setState(e, 'unreachable', { details: bridge.stderr() || null });
            });
          }
          return bridge.client;
        } catch (err) {
          this.deps.log(
            `${e.config.label}: bridge to ${name} failed${err instanceof BridgeError ? ` (${err.failure})` : ''}: ${err instanceof Error ? err.message : String(err)}`,
          );
          if (own && err instanceof BridgeError) {
            e.status = { ...e.status, details: err.stderr || null };
            if (
              err.failure === 'auth' &&
              agentName === null &&
              this.loginCanHelp(e) &&
              !this.signInNotReusable(e, controlPath)
            ) {
              this.askLogin(e);
            }
            // The server will not forward - or the forwarding run, which has
            // no shared master to ride on, could not log in by itself (a
            // password / MFA host): the next run goes without `-R`, through
            // the master, and Settings › Hosts says so on the switch.
            if (
              err.failure === 'forward-refused' ||
              (agentName !== null && err.failure === 'auth')
            ) {
              e.forwardRefused = true;
              this.setAgentForward(e, 'refused');
            }
          }
          throw err;
        }
      },
      // `connect` starts the daemon of this build itself (daemon.js connect).
      spawnDaemon: () => undefined,
      // A dead socket on the host is the host's to clean up (`start`).
      removeDeadSocket: () => undefined,
      log: (m) => this.deps.log(`${e.config.label}: ${m}`),
      startTimeoutMs: this.deps.bridgeTimeoutMs ?? 20_000,
      pollMs: 1000,
      bootDeadlineMs: this.deps.bridgeTimeoutMs ?? 20_000,
      lossPolicy: 'patient',
      backoffMs: this.deps.backoffMs ?? reconnectBackoffMs,
    });
    e.backend = backend;
    backend.onHostOpEvent((ev) => {
      if (e.backend !== backend) return;
      for (const l of e.opListeners) l(ev);
      for (const l of this.allOpListeners) l(e.config.id, ev);
    });
    backend.onExtensionEvent((ev) => {
      if (e.backend !== backend) return;
      for (const l of e.chatListeners) l(ev as unknown as ChatHostEvent);
    });
    backend.onExtensionLost(() => {
      if (e.backend !== backend) return;
      for (const l of e.chatLostListeners) l();
    });
    backend.onCurrentAttached(() => {
      if (e.backend !== backend) return;
      // A new connection: `~/.double0` is asked again (DOUBLE0_HOME may differ
      // under a new runtime).
      e.root = null;
      // What this build's daemon answers (each Phase 2 surface is
      // gated by a capability - Settings and the popover say "update the
      // runtime" for one it lacks).
      const caps = backend.currentCaps();
      if (JSON.stringify(caps) !== JSON.stringify(e.status.caps ?? null)) {
        e.status = { ...e.status, caps };
        this.changed();
      }
      for (const l of e.connectedListeners) l();
      for (const l of this.attachedListeners) l(e.config.id);
    });
    // Another computer attached to the same daemons: Settings ›
    // Hosts names it, and Remove runtime waits for it to go.
    backend.onPeersChange(() => {
      if (e.backend !== backend) return;
      const peers = backend.peers();
      if ((e.status.peers ?? 0) === peers) return;
      e.status = { ...e.status, peers };
      this.changed();
    });
    // Attached before any await: the backend's boot reports the terminals the
    // host kept (`discovered`) before `ready()` settles.
    this.deps.router.attachHost(e.config.id, backend);
    try {
      await backend.ready();
    } catch (err) {
      if (e.backend === backend) this.dropBackend(e);
      return this.failed(e, err, controlPath);
    }
    if (e.backend !== backend) return e.status;
    this.deps.router.setHostOnline(e.config.id, true);
    await this.deps.router.settleHost(e.config.id);
    if (e.status.state !== 'connected') this.setState(e, 'connected', { details: null });
    if (this.deps.onHostReady) {
      try {
        this.deps.onHostReady(
          e.config.id,
          (await backend.list()).map((t) => t.id),
        );
      } catch (err) {
        this.deps.log(`${e.config.label}: listing for the stale sweep failed: ${String(err)}`);
      }
    }
    return e.status;
  }

  /** A fresh `-R` socket name when the host forwards this machine's agent, else null. */
  private agentSockName(e: Entry): string | null {
    if (!e.config.forwardAgent || e.forwardRefused || !e.agentDir) return null;
    return `agent-${randomBytes(8).toString('hex')}.sock`;
  }

  private setAgentForward(e: Entry, state: 'live' | 'off' | 'refused'): void {
    const next = e.config.forwardAgent ? state : null;
    if (e.status.agentForward === next) return;
    e.status = { ...e.status, agentForward: next };
    this.changed();
  }

  /**
   * The host's files and processes for the path resolver (host-runtime.ts ›
   * runtimeFor): one runtime per host, kept across reconnects - its calls go
   * to whichever connection is current, and answer EHOSTDOWN while there is
   * none. An unknown host (a project naming a host this machine lacks) gets
   * a runtime that refuses everything.
   */
  runtime(hostId: string): HostRuntime {
    const e = this.hosts.get(hostId);
    if (!e) return unreachableRuntime(hostId);
    if (e.runtime) return e.runtime;
    const channel: HostOpsChannel = {
      call: async <T>(op: CallOp, args: Record<string, unknown>): Promise<T> => {
        const backend = await this.usableBackend(e);
        if (!backend) throw new HostDownError();
        return backend.callCurrent<T>(op, args).catch((err: unknown) => {
          // No connection to this build's daemon right now: unreachable.
          if (err instanceof Error && /not connected|connection closed/.test(err.message)) {
            throw new HostDownError();
          }
          throw err;
        });
      },
      onEvent: (l) => {
        e.opListeners.add(l);
        return () => e.opListeners.delete(l);
      },
      onConnected: (l) => {
        e.connectedListeners.add(l);
        return () => e.connectedListeners.delete(l);
      },
      onDisconnected: (l) => {
        e.disconnectedListeners.add(l);
        return () => e.disconnectedListeners.delete(l);
      },
    };
    e.runtime = createRemoteRuntime(hostId, channel, { label: () => e.config.label });
    return e.runtime;
  }

  /**
   * The backend a host call goes to: the connected one, or - while a connect
   * attempt is in flight - the one that attempt brings up, waited for up to
   * CONNECTING_WAIT_MS. A host known down (a failed attempt, retrying later)
   * or never woken answers null at once: only an attempt already running is
   * worth the wait, and a background caller (a poll, the search index) must
   * never wake a host that stopped retrying.
   */
  private async usableBackend(e: Entry): Promise<DaemonBackend | null> {
    const usable = (): DaemonBackend | null =>
      e.backend && !e.removed && !this.closed && e.status.state === 'connected' ? e.backend : null;
    const now = usable();
    if (now || !e.attempt || e.removed || this.closed) return now;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      e.attempt.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CONNECTING_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    return usable();
  }

  /**
   * The channel port forwarding uses for a host (port-forward.ts): calls and
   * casts go to this build's daemon over the current bridge, never queued
   * for a later one; its events and drops are the runtime's (kept across
   * reconnects). Null for a host this machine does not know.
   */
  forwardChannel(hostId: string): ForwardChannel | null {
    const e = this.hosts.get(hostId);
    if (!e) return null;
    const live = (): DaemonBackend | null =>
      e.backend && !e.removed && e.status.state === 'connected' ? e.backend : null;
    return {
      call: <T>(op: CallOp, args: Record<string, unknown>): Promise<T> => {
        const backend = live();
        if (!backend) return Promise.reject(new HostDownError());
        return backend.callCurrent<T>(op, args);
      },
      cast: (op, args) => live()?.castCurrent(op, args, 'forward') ?? false,
      canForward: () => live()?.currentSupports('forward') ?? false,
      onEvent: (l) => {
        e.opListeners.add(l);
        return () => e.opListeners.delete(l);
      },
      onDisconnected: (l) => {
        e.disconnectedListeners.add(l);
        return () => e.disconnectedListeners.delete(l);
      },
    };
  }

  /**
   * A host's chats: calls go to this build's daemon over
   * the current bridge (EHOSTDOWN while there is none - never queued), its
   * chat events come back, `onResync` fires on every attach of this build's
   * daemon (events sent in the gap are gone), `onDrop` when the bridge goes
   * (the agents keep running there) and `onLost` when the daemon is gone for
   * good. Null for a host this machine does not know.
   */
  extensionChannel(hostId: string): ChatChannel | null {
    const e = this.hosts.get(hostId);
    if (!e) return null;
    return {
      call: <T>(op: ChatCallOp, args: Record<string, unknown>): Promise<T> =>
        this.call<T>(hostId, op, args),
      onEvent: (l) => {
        e.chatListeners.add(l);
        return () => e.chatListeners.delete(l);
      },
      onLost: (l) => {
        e.chatLostListeners.add(l);
        return () => e.chatLostListeners.delete(l);
      },
      onResync: (l) => {
        e.connectedListeners.add(l);
        return () => e.connectedListeners.delete(l);
      },
      onDrop: (l) => {
        e.disconnectedListeners.add(l);
        return () => e.disconnectedListeners.delete(l);
      },
    };
  }

  /**
   * Bytes sent to the host's daemon ahead of the call that uses them
   * (`transferPut`): a relayed agent archive, a screenshot. Resolves with the
   * transfer id.
   */
  putTransfer(hostId: string, body: Buffer): Promise<string> {
    return sendTransfer(
      <T>(op: CallOp, args: Record<string, unknown>) => this.call<T>(hostId, op, args),
      body,
      newTransferId(),
    );
  }

  /** `~/.double0` on the host (DOUBLE0_HOME honoured), asked once per connection. */
  root(hostId: string): Promise<string> {
    const e = this.hosts.get(hostId);
    if (!e) return Promise.reject(new HostDownError());
    if (!e.root) {
      const asked = this.remoteRoot(hostId);
      e.root = asked;
      asked.catch(() => {
        if (e.root === asked) e.root = null;
      });
    }
    return e.root;
  }

  private async remoteRoot(hostId: string): Promise<string> {
    const r = await this.runtime(hostId).exec(
      'sh',
      ['-c', 'printf "%s" "${DOUBLE0_HOME:-$HOME/.double0}"'],
      // A remote run needs a folder there (found live): the home it reported.
      { cwd: this.hosts.get(hostId)?.status.facts?.home ?? '/', timeoutMs: 10_000 },
    );
    const root = r.stdout.trim();
    if (r.code !== 0 || !root.startsWith('/')) throw new Error('Could not find ~/.double0 there');
    return root;
  }

  /**
   * Leave a session's manifest on its host, so another laptop attached there
   * can open it (session-manifests.ts). Best-effort: a host that is away
   * keeps none, and nothing else depends on it.
   */
  async publishSession(hostId: string, manifest: SessionManifest): Promise<boolean> {
    const e = this.hosts.get(hostId);
    if (!e || e.status.state !== 'connected') return false;
    await publishSessionManifest(this.runtime(hostId).fs, await this.root(hostId), manifest);
    return true;
  }

  /** Forget a session's manifest on its host (archived, deleted, moved away). Best-effort. */
  async forgetSession(hostId: string, sessionId: string): Promise<boolean> {
    const e = this.hosts.get(hostId);
    if (!e || e.status.state !== 'connected') return false;
    await removeSessionManifest(this.runtime(hostId).fs, await this.root(hostId), sessionId);
    return true;
  }

  /**
   * The sessions live on the host, as their manifests describe them: a
   * terminal session with a live terminal there, a chat session whose agent
   * runs there or whose log the host keeps.
   */
  async remoteSessions(hostId: string): Promise<SessionManifest[]> {
    const e = this.hosts.get(hostId);
    if (!e?.backend || e.status.state !== 'connected') throw new HostDownError();
    const live = (await e.backend.list()).map((t) => t.id);
    const root = await this.root(hostId);
    const chats = this.supports(hostId, 'chats');
    const chatLive = chats
      ? await this.call<Array<{ sessionId: string }>>(hostId, 'chatLive', {}).catch(() => [])
      : [];
    const fs = this.runtime(hostId).fs;
    return liveSessionManifests(fs, root, live, {
      chatLive: chatLive.map((c) => c.sessionId),
      chatLogExists: chats
        ? (id) =>
            fs.stat(`${root.replace(/\/+$/, '')}/agent-chats/${id}`).then(
              () => true,
              () => false,
            )
        : undefined,
    });
  }

  label(hostId: string): string | null {
    return this.hosts.get(hostId)?.config.label ?? null;
  }

  /** Every host's op events, tagged with the host (kept across reconnects and new hosts). */
  onOpEvent(listener: (hostId: string, ev: HostOpEvent) => void): () => void {
    this.allOpListeners.add(listener);
    return () => this.allOpListeners.delete(listener);
  }

  /**
   * A host's daemon of this build attached - the first connect and every
   * reconnect: whatever was missed while away is asked again (`usageList`).
   */
  onAttached(listener: (hostId: string) => void): () => void {
    this.attachedListeners.add(listener);
    return () => this.attachedListeners.delete(listener);
  }

  /** Whether the host is connected now and its daemon of this build announces `cap`. */
  supports(hostId: string, cap: DaemonCap): boolean {
    const e = this.hosts.get(hostId);
    return (
      !!e?.backend && !e.removed && e.status.state === 'connected' && e.backend.currentSupports(cap)
    );
  }

  /**
   * One call to the host's daemon of this build (a Phase 2 op - `usageList`,
   * `usageAsk`, `fsIndex`): EHOSTDOWN when not connected, and the client
   * refuses an op whose capability the daemon did not announce.
   */
  call<T>(hostId: string, op: CallOp, args: Record<string, unknown>): Promise<T> {
    const e = this.hosts.get(hostId);
    if (!e?.backend || e.removed || e.status.state !== 'connected') {
      return Promise.reject(new HostDownError());
    }
    return e.backend.callCurrent<T>(op, args).catch((err: unknown) => {
      if (err instanceof Error && /not connected|connection closed/.test(err.message)) {
        throw new HostDownError();
      }
      throw err;
    });
  }

  /**
   * One cast to the host's daemon of this build (a language server's
   * `lspSend`): false when not connected or the daemon
   * lacks `cap` - nothing is queued for a later connection, whose daemon
   * would not know the server.
   */
  cast(hostId: string, op: CastOp, args: Record<string, unknown>, cap: DaemonCap): boolean {
    const e = this.hosts.get(hostId);
    if (!e?.backend || e.removed || e.status.state !== 'connected') return false;
    return e.backend.castCurrent(op, args, cap);
  }

  /**
   * Settings › Hosts › Disconnect: the bridge and the ssh master go, retries
   * stop, and the host stays idle until Connect or a terminal opened there.
   * Its terminals keep running on the host (tabs read Unreachable, and come
   * back on the next connect).
   */
  async disconnect(hostId: string): Promise<void> {
    const e = this.hosts.get(hostId);
    if (!e || e.removed) return;
    e.heldOff = true;
    if (e.retryTimer) clearTimeout(e.retryTimer);
    e.retryTimer = null;
    // An attempt in flight ends first; its outcome is dropped below.
    await e.attempt?.catch(() => undefined);
    if (!e.heldOff || e.removed) return;
    if (e.retryTimer) clearTimeout(e.retryTimer);
    e.retryTimer = null;
    e.retries = 0;
    e.failingSince = null;
    this.dropBackend(e);
    this.markDown(e);
    this.endMaster(e);
    this.setAgentForward(e, 'off');
    this.setState(e, 'idle', { message: null, details: null });
  }

  /** The host's bridge went (each drop; kept across reconnects). A no-op for an unknown host. */
  onDisconnected(hostId: string, listener: () => void): () => void {
    const e = this.hosts.get(hostId);
    if (!e) return () => undefined;
    e.disconnectedListeners.add(listener);
    return () => e.disconnectedListeners.delete(listener);
  }

  /**
   * Settings › Hosts › Remove runtime: only while connected and no
   * terminal lives there. The daemon of this build is shut down (it holds
   * nothing), then `~/.double0/runtime` and `node` are deleted on the host -
   * the token, the records and the trash stay. The next connect installs
   * again.
   */
  async removeRuntime(hostId: string): Promise<void> {
    await this.removeFromHost(hostId, 'runtime');
  }

  /**
   * Settings › Hosts › Remove everything: the same guards and daemon stop as
   * Remove runtime, then all of `~/.double0` and double0's `/tmp` folders go
   * (runtime-install.ts › removeAllFiles). Project folders stay.
   */
  async removeEverything(hostId: string): Promise<void> {
    await this.removeFromHost(hostId, 'all');
  }

  private async removeFromHost(hostId: string, scope: 'runtime' | 'all'): Promise<void> {
    const e = this.hosts.get(hostId);
    if (!e || !e.backend || e.status.state !== 'connected') throw new HostDownError();
    if (this.deps.router.routedIds(hostId).length > 0 || (await e.backend.list()).length > 0) {
      throw Object.assign(new Error('Sessions still run there - stop them first'), {
        code: 'EBUSY',
      });
    }
    // Another computer works on this host: the runtime folder is
    // shared, and its daemon would lose the files it runs from.
    if (e.backend.peers() > 0) {
      throw Object.assign(
        new Error(`Another computer is connected to ${e.config.label} - disconnect it first`),
        { code: 'EBUSY' },
      );
    }
    // The socket folder hangs off the resolved root (a long home moves it to
    // /tmp) - asked while the daemon still answers.
    const socketDir =
      scope === 'all' ? remoteLayout(await this.root(hostId), posix.join).socketDir : null;
    const controlPath = this.controlPath();
    // The daemon exits FIRST, through the backend that still holds its
    // connection (detachHost's own shutdown keeps sessions and lets the
    // clients go - after it, a stop would reach nobody and `rm -rf` would
    // run under a live daemon). Unhooked from the entry before, so its
    // bridge closing reads as the removal, not as "unreachable".
    const backend = e.backend;
    e.backend = null;
    await backend.shutdown({ stopSessions: true }).catch(() => undefined);
    this.deps.router.detachHost(hostId);
    this.deps.onHostRuntimeRemoved?.(hostId);
    const shell = this.shell(e, controlPath);
    const r =
      scope === 'all'
        ? await this.ops.removeAllFiles(shell, { socketDir })
        : await this.ops.removeRuntimeFiles(shell);
    if (scope === 'all') e.root = null;
    e.status = { ...e.status, facts: e.status.facts ? { ...e.status.facts, build: null } : null };
    const what = scope === 'all' ? "double0's files" : 'The runtime';
    this.setState(e, 'idle', { message: r.code === 0 ? null : `${what} could not be removed` });
    if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || 'remove failed');
  }

  /** A login tab already got through and no master carries it (see `failed`). */
  private signInNotReusable(e: Entry, controlPath: string | null): boolean {
    return e.afterLogin && controlPath === null;
  }

  private failed(e: Entry, err: unknown, controlPath: string | null): HostStatus {
    const failure: SshFailure =
      err instanceof HostRunError || err instanceof BridgeError ? err.failure : 'unknown';
    const stderr = err instanceof HostRunError || err instanceof BridgeError ? err.stderr : '';
    const message = err instanceof Error ? err.message : String(err);
    this.deps.log(`${e.config.label}: connect failed (${failure}): ${message}`);
    this.markDown(e);
    if (failure === 'auth' && this.signInNotReusable(e, controlPath)) {
      // The login tab got through, yet a run of ours is still refused: with
      // no shared master (Windows' ssh has no ControlMaster) a password, MFA
      // or key passphrase answered there is gone - another tab would loop.
      this.setState(e, 'error', {
        message: `${e.config.label} needs a key ssh can use without asking - ssh on this computer cannot reuse a password or passphrase sign-in. Add your key to the ssh agent, or give ${e.config.label} its own key.`,
        details: stderr || null,
      });
      return e.status;
    }
    if (failure === 'auth' && !this.loginCanHelp(e)) {
      // The host's own key, no passphrase, refused: no prompt could fix it
      // (password fallback is off for such a host) - say what to change.
      this.setState(e, 'error', {
        message: `${e.config.label} refused this key - add the key the server has`,
        details: stderr || null,
      });
      return e.status;
    }
    if (failure === 'auth') {
      this.setState(e, 'needs-login', {
        message: `Sign in to ${e.config.label}`,
        details: stderr || null,
      });
      this.askLogin(e);
      return e.status;
    }
    if (failure === 'remote' || failure === 'runtime-missing') {
      this.setState(e, 'error', { message, details: stderr || null });
      return e.status;
    }
    this.setState(e, 'unreachable', { message, details: stderr || null });
    this.scheduleRetry(e);
    return e.status;
  }

  /** Every non-connected outcome of an attempt: parked tabs may now say so. */
  private markDown(e: Entry): void {
    this.deps.router.markHostDown(e.config.id);
  }

  /**
   * A login tab can get this host in: always on the user's own ssh setup
   * (password, passphrase, MFA, host key); with the host's own key only when
   * that key has a passphrase to type.
   */
  private loginCanHelp(e: Entry): boolean {
    if (!this.deps.identityFile?.(e.config.id)) return true;
    return this.deps.identityHasPassphrase?.(e.config.id) ?? true;
  }

  private askLogin(e: Entry): void {
    if (this.claimLogin(e.config.id)) this.deps.onLoginNeeded(e.config.id);
  }

  /**
   * One login tab per host at a time, whichever window asks: true when the
   * caller may show it (released by `loginClosed`).
   */
  claimLogin(hostId: string): boolean {
    const e = this.hosts.get(hostId);
    if (!e || e.loginAsked) return false;
    e.loginAsked = true;
    return true;
  }

  private scheduleRetry(e: Entry): void {
    if (e.removed || this.closed || e.retryTimer) return;
    e.failingSince ??= this.now();
    const busy = this.deps.router.routedIds(e.config.id).length > 0;
    if (!busy && this.now() - e.failingSince > (this.deps.idleRetryMs ?? IDLE_RETRY_MS)) {
      // Nothing waits on this host: stop, and connect again on the next use.
      this.setState(e, 'unreachable');
      return;
    }
    const delay = (this.deps.backoffMs ?? reconnectBackoffMs)(e.retries);
    e.retries += 1;
    e.retryTimer = setTimeout(() => {
      e.retryTimer = null;
      void this.connect(e.config.id);
    }, delay);
    e.retryTimer.unref?.();
  }

  private dropBackend(e: Entry): void {
    const backend = e.backend;
    e.backend = null;
    if (!backend) return;
    this.deps.router.detachHost(e.config.id);
  }

  /** The login tab's command line (ssh-argv.ts › interactiveArgv). */
  loginCommand(hostId: string): string | null {
    const e = this.hosts.get(hostId);
    if (!e) return null;
    return (this.deps.loginLine ?? shellLine)(
      this.deps.sshPath,
      interactiveArgv(this.target(e.config), { controlPath: this.controlPath() }),
    );
  }

  /** The login tab went away (closed by the user, or done): a new failure may ask again. */
  loginClosed(hostId: string): void {
    const e = this.hosts.get(hostId);
    if (e) e.loginAsked = false;
  }

  /** A host folder listing for the Add project picker (`fsReadDir`). */
  async readDir(hostId: string, path: string): Promise<HostDirListing> {
    const e = this.hosts.get(hostId);
    if (!e?.backend || e.status.state !== 'connected') throw new Error('Host is unreachable');
    return e.backend.callCurrent<HostDirListing>('fsReadDir', { path, dirsOnly: true });
  }

  /**
   * Let a host go (removed from the store): bridges closed, retries stopped,
   * the master ended. Its terminals keep running on the host.
   */
  async remove(hostId: string, opts: { forget: boolean } = { forget: true }): Promise<void> {
    const e = this.hosts.get(hostId);
    if (!e) return;
    e.removed = true;
    if (e.retryTimer) clearTimeout(e.retryTimer);
    this.dropBackend(e);
    this.hosts.delete(hostId);
    if (opts.forget) this.deps.writeFacts?.(hostId, null);
    this.deps.onHostRemoved?.(hostId);
    this.endMaster(e);
    this.changed();
  }

  /** End the host's ssh ControlMaster (`-O exit`), if one runs. */
  private endMaster(e: Entry): void {
    const controlPath = this.controlPath();
    if (!controlPath) return;
    try {
      const child = (this.deps.spawnImpl ?? spawn)(
        this.deps.sshPath,
        masterExitArgv(this.target(e.config), controlPath),
        { stdio: 'ignore', windowsHide: true },
      );
      child.on('error', () => undefined);
    } catch {
      // No master to end.
    }
  }

  /** Quit: stop retrying; the router's shutdown lets the bridges go. */
  close(): void {
    this.closed = true;
    for (const e of this.hosts.values()) {
      if (e.retryTimer) clearTimeout(e.retryTimer);
      e.retryTimer = null;
    }
  }
}
