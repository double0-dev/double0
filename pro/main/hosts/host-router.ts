import type { AgentStatus } from '../../../src/main/terminal-modes';
import type { InputEntry } from '../../../src/main/terminal-inputs';
import type {
  HostSpawnRequest,
  TerminalSnapshot,
  TerminalSummary,
} from '../../../src/main/pty-host';
import type { BackendEvent, DaemonInfo, TerminalBackend } from '../../../src/main/terminal-backend';
import type { ChatCallOp, ChatChannel } from '../agent-chat/chat-backend';
import type { ChatHostEvent } from '../agent-chat/chat-host';
import type { ResizeKind } from '../../../src/main/daemon/protocol';

/**
 * Main's one `TerminalBackend` once remote hosts exist.
 * Pure routing over injected
 * backends: this machine's (the session daemon or in-process - unchanged) and
 * one per remote host (a patient `DaemonBackend` over the ssh bridge, which
 * hosts/host-manager.ts attaches once the host answered).
 *
 * Rules:
 * - Every id this router does not route to a host is local; local behaviour
 *   is exactly the local backend's.
 * - `ready()` is the LOCAL backend's: a slow or absent server never delays a
 *   local terminal.
 * - A spawn for a host that is not online never runs anywhere else and never
 *   fails: the id is reported `unreachable` at once and the spawn waits for the
 *   host to come back (then `reachable`), or for the tab to be closed.
 * - A host going away (offline, detached) reports its routed ids
 *   `unreachable`, never `lost`: only that host's reconnected daemon decides
 *   what is gone.
 */
export type RoutedSpawnRequest = HostSpawnRequest & { hostId?: string | null };

type Host = {
  backend: TerminalBackend | null;
  online: boolean;
  /**
   * The host's manager gave up on an attempt (or a live bridge dropped):
   * parked tabs say Unreachable. While it is merely connecting - every launch
   * - they wait quietly, so the overlay and the banner never flash.
   */
  down: boolean;
  off: (() => void) | null;
  /** The host daemon's CLI chat events (the chat view over a remote tab's Claude). */
  offChat: (() => void) | null;
  /** Resolved (and replaced) whenever the host turns online. */
  waiters: Set<() => void>;
};

/** A spawn waiting for its host: cancelled by a kill of its id. */
type Parked = { hostId: string; cancel: () => void };

export class HostRouter implements TerminalBackend {
  private readonly listeners = new Set<(ev: BackendEvent) => void>();
  private readonly hosts = new Map<string, Host>();
  /** Remote terminal id → its host. Anything absent is local. */
  private readonly routes = new Map<string, string>();
  private readonly parked = new Map<string, Parked>();
  /** Remote spawns awaiting their host's answer - never judged lost meanwhile. */
  private readonly spawning = new Set<string>();
  /** Routed ids last reported unreachable (their windows show a stale screen). */
  private readonly unreachable = new Set<string>();

  private readonly readyPromise: Promise<void>;

  constructor(
    private readonly local: TerminalBackend,
    private readonly log: (message: string) => void = () => {},
    /** Also waited for by `ready()` - main's read of the remote project roots. */
    gate: Promise<unknown> = Promise.resolve(),
  ) {
    this.readyPromise = Promise.all([local.ready(), gate.catch(() => undefined)]).then(
      () => undefined,
    );
    local.onEvent((ev) => {
      // A remote id never speaks through the local backend.
      if ('id' in ev && typeof ev.id === 'string' && this.routes.has(ev.id)) return;
      this.emit(ev);
    });
  }

  private emit(ev: BackendEvent): void {
    if (ev.type === 'unreachable') for (const id of ev.ids) this.unreachable.add(id);
    else if (ev.type === 'reachable' || ev.type === 'lost') {
      for (const id of ev.ids) this.unreachable.delete(id);
    } else if (ev.type === 'exit') this.unreachable.delete(ev.id);
    for (const l of this.listeners) l(ev);
  }

  private hostEntry(hostId: string): Host {
    let h = this.hosts.get(hostId);
    if (!h) {
      h = {
        backend: null,
        online: false,
        down: false,
        off: null,
        offChat: null,
        waiters: new Set(),
      };
      this.hosts.set(hostId, h);
    }
    return h;
  }

  // --- what host-manager.ts drives ------------------------------------------------

  /**
   * A host's backend, once its daemon answered. Its events flow from now on;
   * a backend replaced by a new one (a fresh connect) takes the routes over.
   */
  attachHost(hostId: string, backend: TerminalBackend): void {
    const h = this.hostEntry(hostId);
    if (h.backend === backend) return;
    h.off?.();
    h.offChat?.();
    h.offChat = null;
    h.backend = backend;
    h.off = backend.onEvent((ev) => this.onHostEvent(hostId, backend, ev));
    // The chat view over a remote tab's Claude runs beside it in the host's
    // daemon: its chunks join the local chat channel's stream.
    void backend
      .extensionChannel?.()
      .then((ext) => {
        const channel = ext as ChatChannel | null;
        if (!channel || h.backend !== backend) return;
        h.offChat = channel.onEvent((ev) => {
          // Its resets too: a `/clear` there starts the view over here.
          if (ev.type !== 'chat-status' && ev.sessionId.startsWith('cli:')) {
            for (const l of this.chatListeners) l(ev);
          }
        });
      })
      .catch(() => undefined);
  }

  private readonly chatListeners = new Set<(ev: ChatHostEvent) => void>();

  /**
   * Whether a host takes requests now. Turning offline reports every routed
   * id unreachable; turning online releases the parked spawns and reports the
   * routed ids reachable (their windows replay what they missed).
   */
  setHostOnline(hostId: string, online: boolean): void {
    const h = this.hostEntry(hostId);
    if (h.online === online) return;
    h.online = online && h.backend !== null;
    if (!h.online) {
      // A host that was online and dropped is down: everything routed there,
      // parked spawns included, is unreachable now.
      this.markHostDown(hostId);
      return;
    }
    h.down = false;
    const waiters = [...h.waiters];
    h.waiters.clear();
    for (const w of waiters) w();
  }

  /**
   * The host's manager could not reach it (an attempt failed): every id
   * routed there that was not reported yet - parked spawns included - is
   * unreachable now. Idempotent per id.
   */
  markHostDown(hostId: string): void {
    const h = this.hostEntry(hostId);
    if (h.online) return;
    h.down = true;
    const ids = this.routedIds(hostId).filter((id) => !this.unreachable.has(id));
    if (ids.length > 0) this.emit({ type: 'unreachable', ids, hostId });
  }

  private readonly parkedListeners = new Set<(hostId: string) => void>();

  /** A spawn parked for a host that is not online - its manager may wake it. */
  onParked(listener: (hostId: string) => void): () => void {
    this.parkedListeners.add(listener);
    return () => this.parkedListeners.delete(listener);
  }

  /** The last size asked for a parked spawn: the shell starts on it. */
  private readonly parkedSizes = new Map<string, { cols: number; rows: number }>();

  /**
   * A fresh backend for a host answered (a manual reconnect, a retry after a
   * failed boot): compare what it lists with what is routed here. Ids it
   * holds that were reported unreachable are reachable again (their windows
   * replay); routed ids it does not hold died on the host - lost. Spawns
   * still parked are left to their own wait.
   */
  async settleHost(hostId: string): Promise<void> {
    const h = this.hosts.get(hostId);
    if (!h?.online || !h.backend) return;
    let live: Set<string>;
    try {
      live = new Set((await h.backend.list()).map((t) => t.id));
    } catch {
      return;
    }
    const routed = this.routedIds(hostId).filter(
      (id) => !this.parked.has(id) && !this.spawning.has(id),
    );
    const back = routed.filter((id) => live.has(id) && this.unreachable.has(id));
    const lost = routed.filter((id) => !live.has(id));
    for (const id of lost) this.routes.delete(id);
    if (lost.length > 0) this.emit({ type: 'lost', ids: lost });
    if (back.length > 0) this.emit({ type: 'reachable', ids: back, hostId });
  }

  /**
   * The host is no longer this app's (removed in Settings): its backend is let
   * go and its terminals stay unreachable here - they still run on the host.
   */
  detachHost(hostId: string): void {
    const h = this.hosts.get(hostId);
    if (!h) return;
    this.setHostOnline(hostId, false);
    h.off?.();
    h.off = null;
    h.offChat?.();
    h.offChat = null;
    const backend = h.backend;
    h.backend = null;
    void backend?.shutdown({ stopSessions: false }).catch(() => undefined);
  }

  isOnline(hostId: string): boolean {
    return this.hosts.get(hostId)?.online ?? false;
  }

  /** The ids routed to a host. */
  routedIds(hostId: string): string[] {
    return [...this.routes].filter(([, h]) => h === hostId).map(([id]) => id);
  }

  hostOf(id: string): string | null {
    return this.routes.get(id) ?? null;
  }

  /** This machine's daemons; a host's daemon updates through its runtime instead. */
  daemons(): DaemonInfo[] {
    return (this.local.daemons?.() ?? []).map((d) => ({
      ...d,
      ids: d.ids.filter((id) => !this.routes.has(id)),
    }));
  }

  private onHostEvent(hostId: string, backend: TerminalBackend, ev: BackendEvent): void {
    if (this.hosts.get(hostId)?.backend !== backend) return;
    switch (ev.type) {
      case 'discovered':
        for (const t of ev.terminals) this.routes.set(t.id, hostId);
        this.emit(ev);
        return;
      case 'lost': {
        const ids = ev.ids.filter((id) => this.routes.get(id) === hostId);
        for (const id of ids) this.routes.delete(id);
        if (ids.length > 0) this.emit({ type: 'lost', ids });
        return;
      }
      case 'unreachable':
      case 'reachable': {
        const ids = ev.ids.filter((id) => this.routes.get(id) === hostId);
        if (ids.length > 0) this.emit({ type: ev.type, ids, hostId });
        return;
      }
      default:
        // A terminal event: only from the host that holds the id.
        if (this.routes.get(ev.id) !== hostId) return;
        if (ev.type === 'exit') this.routes.delete(ev.id);
        this.emit(ev);
    }
  }

  /** Resolves once the host is online; false when the wait was cancelled. */
  private waitOnline(hostId: string, id: string): Promise<boolean> {
    const h = this.hostEntry(hostId);
    if (h.online) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const done = (): void => {
        this.parked.delete(id);
        resolve(true);
      };
      h.waiters.add(done);
      this.parked.set(id, {
        hostId,
        cancel: () => {
          h.waiters.delete(done);
          this.parked.delete(id);
          resolve(false);
        },
      });
    });
  }

  private backendFor(id: string): TerminalBackend | null {
    const hostId = this.routes.get(id);
    if (hostId === undefined) return this.local;
    const h = this.hosts.get(hostId);
    return h?.online && h.backend ? h.backend : null;
  }

  // --- TerminalBackend -------------------------------------------------------------

  ready(): Promise<void> {
    return this.readyPromise;
  }

  onEvent(listener: (ev: BackendEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async spawn(req: RoutedSpawnRequest): Promise<boolean | 'existing'> {
    const { hostId, ...request } = req;
    if (!hostId) {
      // The local backend never loses a reply; 'unknown' cannot come from it.
      const r = await this.local.spawn(request);
      return r === 'unknown' ? false : r;
    }
    // Routed first: the resize / input casts that follow the create belong to
    // this host whatever happens next.
    this.routes.set(request.id, hostId);
    for (;;) {
      if (!this.isOnline(hostId)) {
        // Unreachable only once the host is known down; a host still
        // connecting (every launch) is waited for without alarming anyone.
        if (this.hostEntry(hostId).down) {
          this.emit({ type: 'unreachable', ids: [request.id], hostId });
        }
        const waiting = this.waitOnline(hostId, request.id);
        for (const l of this.parkedListeners) l(hostId);
        const ok = await waiting;
        const size = this.parkedSizes.get(request.id);
        this.parkedSizes.delete(request.id);
        if (!ok) return false;
        if (size) {
          request.cols = size.cols;
          request.rows = size.rows;
        }
        // Its window showed the overlay: lift it (the xterm is rebuilt and
        // replays; the shell has not printed anything yet anyway).
        if (this.unreachable.has(request.id)) {
          this.emit({ type: 'reachable', ids: [request.id], hostId });
        }
      }
      const backend = this.hosts.get(hostId)?.backend;
      if (!backend) return false;
      this.spawning.add(request.id);
      let result: boolean | 'existing' | 'unknown';
      try {
        result = await backend.spawn(request);
      } finally {
        this.spawning.delete(request.id);
      }
      if (result === 'unknown') {
        // The reply went down with the bridge: park again and
        // ask once the host is back - spawn is keyed by this id, so a shell
        // that did start there is refused, found in the list and adopted
        // ('existing'); one that did not starts then. Never a second shell,
        // never an exit for a shell that may be running.
        // (The bridge's close turned the host offline before this line ran.)
        this.log(`spawn of ${request.id} on ${hostId}: outcome unknown - waiting for the host`);
        continue;
      }
      if (result === false && this.routes.get(request.id) === hostId) {
        this.log(`spawn of ${request.id} on ${hostId} failed`);
        this.routes.delete(request.id);
      }
      return result;
    }
  }

  async list(): Promise<TerminalSummary[]> {
    const out = await this.local.list();
    for (const [hostId, h] of this.hosts) {
      if (!h.online || !h.backend) continue;
      try {
        out.push(...(await h.backend.list()));
      } catch {
        this.log(`list on ${hostId} failed`);
      }
    }
    return out;
  }

  async adopt(id: string): Promise<TerminalSnapshot | null> {
    return (await this.backendFor(id)?.adopt(id)) ?? null;
  }

  input(id: string, data: string): void {
    this.backendFor(id)?.input(id, data);
  }
  resize(id: string, cols: number, rows: number, kind?: ResizeKind): void {
    // A spawn waiting for its host keeps the latest grid it was given (a
    // window laid out meanwhile) and starts on it - dropped, the shell came up
    // at the create's size and nothing ever refit it.
    if (this.parked.has(id)) {
      this.parkedSizes.set(id, { cols, rows });
      return;
    }
    const b = this.backendFor(id);
    if (kind) b?.resize(id, cols, rows, kind);
    else b?.resize(id, cols, rows);
  }
  pause(id: string): void {
    this.backendFor(id)?.pause(id);
  }
  resume(id: string): void {
    this.backendFor(id)?.resume(id);
  }
  kill(id: string): void {
    const parked = this.parked.get(id);
    if (parked) parked.cancel();
    this.parkedSizes.delete(id);
    const hostId = this.routes.get(id);
    if (hostId === undefined) {
      this.local.kill(id);
      return;
    }
    // A tab close ends the shell on the host. Offline, the close cannot reach
    // it: the shell lives on there (listed again on the next connect).
    this.backendFor(id)?.kill(id);
    this.routes.delete(id);
  }
  setTone(dark: boolean): void {
    this.local.setTone(dark);
    for (const h of this.hosts.values()) if (h.online) h.backend?.setTone(dark);
  }
  noteLine(id: string, text: string, ref: number): void {
    this.backendFor(id)?.noteLine(id, text, ref);
  }
  async size(id: string): Promise<{ cols: number; rows: number } | null> {
    return (await this.backendFor(id)?.size(id)) ?? null;
  }
  async foregroundBusy(id: string): Promise<boolean> {
    return (await this.backendFor(id)?.foregroundBusy(id)) ?? false;
  }
  async inputList(id: string): Promise<InputEntry[]> {
    return (await this.backendFor(id)?.inputList(id)) ?? [];
  }

  /** Split ids by the backend that holds them and merge the answers. */
  private async fanOut<T>(
    ids: string[],
    ask: (b: TerminalBackend, ids: string[]) => Promise<T[]>,
  ): Promise<T[]> {
    const by = new Map<TerminalBackend, string[]>();
    for (const id of ids) {
      const b = this.backendFor(id);
      if (!b) continue;
      const list = by.get(b) ?? [];
      list.push(id);
      by.set(b, list);
    }
    const out: T[] = [];
    for (const [b, subset] of by) {
      try {
        out.push(...(await ask(b, subset)));
      } catch {
        // A host mid-disconnect answers nothing for its ids.
      }
    }
    return out;
  }

  markerDriven(ids: string[]): Promise<string[]> {
    return this.fanOut(ids, (b, s) => b.markerDriven(s));
  }
  agentStatus(ids: string[]): Promise<{ id: string; status: AgentStatus }[]> {
    return this.fanOut(ids, (b, s) => b.agentStatus(s));
  }

  /**
   * Settings › Sessions › Stop all, per machine: null / absent =
   * this machine's terminals only; a host id = that host's, through its own
   * daemon (nothing when it is not connected - its shells cannot be reached).
   */
  async killAll(hostId: string | null = null): Promise<void | boolean> {
    if (!hostId) return this.local.killAll();
    const h = this.hosts.get(hostId);
    // Not connected: the shells there cannot be reached - they keep running,
    // so the caller must not report them ended (and their tabs stay).
    if (!h?.online || !h.backend) return false;
    if ((await h.backend.killAll().catch(() => false)) === false) return false;
    for (const id of this.routedIds(hostId)) {
      this.parked.get(id)?.cancel();
      this.parkedSizes.delete(id);
      this.routes.delete(id);
    }
    return true;
  }

  /**
   * Quit: the local backend as asked; every host's bridge is simply let go -
   * a quit never stops a remote session.
   */
  async shutdown(opts: { stopSessions: boolean }): Promise<void> {
    for (const p of [...this.parked.values()]) p.cancel();
    const remotes = [...this.hosts.values()]
      .map((h) => h.backend)
      .filter((b): b is TerminalBackend => !!b);
    await Promise.all([
      this.local.shutdown(opts),
      ...remotes.map((b) => b.shutdown({ stopSessions: false }).catch(() => undefined)),
    ]);
  }

  /**
   * The local daemon's chat channel, with a remote tab's CLI chat ops sent to
   * its host's daemon (which follows that tab's Claude beside it) and those
   * chats' chunks merged in. ACP chats stay on this machine (Phase 2).
   */
  async extensionChannel(): Promise<ChatChannel | null> {
    const local = (
      this.local.extensionChannel ? await this.local.extensionChannel() : null
    ) as ChatChannel | null;
    if (!local) return null;
    return {
      call: <T>(op: ChatCallOp, args: Record<string, unknown>): Promise<T> => {
        const ptyId = typeof args.ptyId === 'string' ? args.ptyId : null;
        const hostId = ptyId ? this.routes.get(ptyId) : undefined;
        if (hostId === undefined || !op.startsWith('cli')) return local.call<T>(op, args);
        const h = this.hosts.get(hostId);
        if (!h?.online || !h.backend?.callCurrent) {
          return Promise.reject(new Error('Host is unreachable'));
        }
        return h.backend.callCurrent<T>(op, args);
      },
      onEvent: (listener) => {
        const off = local.onEvent(listener);
        this.chatListeners.add(listener);
        return () => {
          off();
          this.chatListeners.delete(listener);
        };
      },
      onLost: (listener) => local.onLost(listener),
      onResync: (listener) => local.onResync(listener),
    };
  }

  currentDaemonWelcome(id: string): Promise<Readonly<Record<string, unknown>> | null> {
    const hostId = this.routes.get(id);
    if (hostId !== undefined) {
      const h = this.hosts.get(hostId);
      return h?.online && h.backend?.currentDaemonWelcome
        ? h.backend.currentDaemonWelcome(id).catch(() => null)
        : Promise.resolve(null);
    }
    return this.local.currentDaemonWelcome
      ? this.local.currentDaemonWelcome(id)
      : Promise.resolve(null);
  }
}
