import {
  DeviceError,
  platformOf,
  type AttachInfo,
  type DeviceBackend,
  type DeviceInfo,
  type DevicePlatform,
  type StreamHandle,
} from './device-backend';
import { LogRing } from './device-logs';
import { avcCodecOf } from './frame-envelope';
import { FrameFanout, type FanoutSubscriber } from './frame-fanout';
import { settled, SETTLE_DEFAULTS, type SettleOptions } from './settle';

/**
 * Devices by id across the backends:
 * attach, one stream per device shared by every subscriber,
 * one log ring per device, which app the logs follow, and which devices each
 * session has attached (the active one first).
 *
 * Electron-free: the IPC module hands windows' ports in as subscribers.
 */

/** A stream nobody watches stops after this grace (a tab switch back and forth). */
const STREAM_GRACE_MS = 2_000;
/** A device nobody used for this long is detached (its helper ends). */
const IDLE_DETACH_MS = 2 * 60_000;
/** How long an agent's action keeps the stream up after it (its next command reuses the tree). */
const LINGER_MS = 30_000;

type Live = {
  id: string;
  attach: Promise<AttachInfo>;
  fanout: FrameFanout;
  stream: Promise<StreamHandle> | null;
  /** When the running stream started; null while none runs. */
  streamSince: number | null;
  stopTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  ring: LogRing;
  logApp: string | null;
  logStop: { stop(): void } | null;
};

export type DeviceEvents = {
  /** The device list may have changed (boot, attach, a phone plugged in). */
  changed(): void;
  /** The iOS helper is compiling (a line), or done (null). */
  preparing(platform: DevicePlatform, line: string | null): void;
};

export class DeviceManager {
  private readonly live = new Map<string, Live>();
  /** sessionId -> attached device ids, the active one first. */
  private readonly sessionDevices = new Map<string, string[]>();

  constructor(
    private readonly backends: Partial<Record<DevicePlatform, DeviceBackend>>,
    private readonly events: Partial<DeviceEvents> = {},
  ) {}

  backend(id: string): DeviceBackend {
    const p = platformOf(id);
    const b = p ? this.backends[p] : undefined;
    if (!b) throw new DeviceError('No such device', 'ENODEVICE');
    return b;
  }

  async availability(): Promise<Record<DevicePlatform, { ok: boolean; reason?: string }>> {
    const out = {} as Record<DevicePlatform, { ok: boolean; reason?: string }>;
    for (const p of ['ios', 'android'] as const) {
      const b = this.backends[p];
      if (!b) {
        out[p] = {
          ok: false,
          reason: p === 'ios' ? 'iOS simulators need a Mac.' : 'Not available.',
        };
        continue;
      }
      const a = await b
        .available()
        .catch((e: unknown) => ({ ok: false as const, reason: String(e) }));
      out[p] = a.ok ? { ok: true } : { ok: false, reason: a.reason };
    }
    return out;
  }

  async list(): Promise<DeviceInfo[]> {
    const lists = await Promise.all(
      Object.values(this.backends).map((b) => (b ? b.list().catch(() => []) : [])),
    );
    return lists.flat();
  }

  /** Power the device off: its stream, helper and logs end first. */
  async shutdown(id: string): Promise<void> {
    const backend = this.backend(id);
    if (!backend.shutdown)
      throw new DeviceError('This device cannot be shut down from here', 'EUNSUPPORTED');
    await this.detach(id);
    await backend.shutdown(id);
    this.events.changed?.();
  }

  async boot(id: string): Promise<void> {
    await this.backend(id).boot(id);
    this.events.changed?.();
  }

  private liveOf(id: string): Live {
    let l = this.live.get(id);
    if (!l) {
      const backend = this.backend(id);
      const attach = backend.attach(id);
      const created: Live = {
        id,
        attach,
        fanout: new FrameFanout(
          () => void created.stream?.then((s) => s.keyframe()).catch(() => {}),
          avcCodecOf,
        ),
        stream: null,
        streamSince: null,
        stopTimer: null,
        idleTimer: null,
        ring: new LogRing(),
        logApp: null,
        logStop: null,
      };
      l = created;
      this.live.set(id, l);
      attach.catch(() => {
        if (this.live.get(id) === created) this.live.delete(id);
      });
    }
    this.touchIdle(l);
    return l;
  }

  private touchIdle(l: Live): void {
    if (l.idleTimer) clearTimeout(l.idleTimer);
    l.idleTimer = setTimeout(() => {
      if (l.fanout.size > 0) return this.touchIdle(l);
      void this.detach(l.id);
    }, IDLE_DETACH_MS);
    l.idleTimer.unref?.();
  }

  /** Attach (start the helper or the server); idempotent. */
  async attach(id: string): Promise<AttachInfo> {
    const info = await this.liveOf(id).attach;
    this.events.changed?.();
    return info;
  }

  async detach(id: string): Promise<void> {
    this.lingers.get(id)?.();
    const l = this.live.get(id);
    // Every session lets it go, whether or not it was ever streamed here.
    for (const [sid, ids] of this.sessionDevices) {
      const rest = ids.filter((d) => d !== id);
      if (rest.length) this.sessionDevices.set(sid, rest);
      else this.sessionDevices.delete(sid);
    }
    if (!l) return;
    this.live.delete(id);
    if (l.stopTimer) clearTimeout(l.stopTimer);
    if (l.idleTimer) clearTimeout(l.idleTimer);
    l.logStop?.stop();
    const s = await l.stream?.catch(() => null);
    s?.stop();
    await this.backend(id)
      .detach(id)
      .catch(() => {});
    for (const [sid, ids] of this.sessionDevices) {
      const rest = ids.filter((d) => d !== id);
      if (rest.length) this.sessionDevices.set(sid, rest);
      else this.sessionDevices.delete(sid);
    }
  }

  /** Subscribe to a device's frames; the stream starts with the first subscriber. */
  async subscribe(
    id: string,
    sub: FanoutSubscriber,
    opts: { quiet?: boolean } = {},
  ): Promise<{ ack(seq: number): void; remove(): void }> {
    const l = this.liveOf(id);
    await l.attach;
    if (l.stopTimer) {
      clearTimeout(l.stopTimer);
      l.stopTimer = null;
    }
    const handle = l.fanout.add(sub, opts);
    if (!l.stream) {
      l.stream = this.backend(id).stream(id, (f) => l.fanout.push(f));
      const started = l.stream;
      started.then(
        () => {
          if (l.stream === started) l.streamSince = Date.now();
        },
        () => {
          l.stream = null;
          l.streamSince = null;
        },
      );
    }
    await l.stream;
    return {
      ack: handle.ack,
      remove: () => {
        handle.remove();
        if (l.fanout.size > 0 || l.stopTimer) return;
        l.stopTimer = setTimeout(() => {
          l.stopTimer = null;
          if (l.fanout.size > 0) return;
          const s = l.stream;
          l.stream = null;
          l.streamSince = null;
          void s?.then((h) => h.stop()).catch(() => {});
        }, STREAM_GRACE_MS);
      },
    };
  }

  /**
   * Watch the screen around an action (an agent needs no window): call it
   * before acting, then `done()` waits until the screen stops changing - the
   * first frame within `firstFrameMs` (a cold app start draws late), then no
   * frame for `quietMs`, `maxMs` at most - and answers whether it changed.
   * The watcher is quiet: it asks for no keyframe, which would read as a change.
   */
  async watchScreen(
    id: string,
    o: Partial<SettleOptions> = {},
  ): Promise<{ done(): Promise<boolean> }> {
    const opts = { ...SETTLE_DEFAULTS, ...o };
    this.liveOf(id);
    const frames: number[] = [];
    const sub = await this.subscribe(id, { post: () => frames.push(Date.now()) }, { quiet: true });
    return {
      done: async () => {
        const start = Date.now();
        try {
          // Frames before `done` was called (the action's own) count from its start.
          while (!settled(frames, start, Date.now(), opts)) {
            await new Promise((r) => setTimeout(r, 50));
          }
        } finally {
          // Keep the stream a while: the agent's next command can then tell
          // an unchanged screen and reuse its tree (screenUnchangedSince).
          void this.linger(id);
          sub.remove();
        }
        return frames.length > 0;
      },
    };
  }

  private readonly lingers = new Map<string, () => void>();

  /** A quiet watcher that keeps the device's stream up for `ms` (the last one wins). */
  private async linger(id: string, ms = LINGER_MS): Promise<void> {
    this.lingers.get(id)?.();
    let removed = false;
    let handle: { remove(): void } | null = null;
    const stop = (): void => {
      removed = true;
      handle?.remove();
      if (this.lingers.get(id) === stop) this.lingers.delete(id);
    };
    this.lingers.set(id, stop);
    handle = await this.subscribe(id, { post: () => {} }, { quiet: true }).catch(() => null);
    if (removed) handle?.remove();
    setTimeout(stop, ms).unref?.();
  }

  /** A window's decoder broke: start the picture over with a keyframe. */
  requestKeyframe(id: string): void {
    void this.live
      .get(id)
      ?.stream?.then((h) => h.keyframe())
      .catch(() => {});
  }

  /**
   * Whether the screen is known not to have changed since `since`: a stream
   * ran the whole time and drew nothing after it. Unknown (no stream) is no.
   */
  screenUnchangedSince(id: string, since: number): boolean {
    const l = this.live.get(id);
    if (!l || l.streamSince === null || l.streamSince > since) return false;
    return l.fanout.lastFrameAt <= since;
  }

  /** Wait for the screen to settle with nothing acted (`d0 device wait`). */
  async settle(id: string, maxMs = 5_000): Promise<boolean> {
    const w = await this.watchScreen(id, { maxMs, firstFrameMs: Math.min(1_500, maxMs) });
    return w.done();
  }

  ring(id: string): LogRing {
    return this.liveOf(id).ring;
  }

  logApp(id: string): string | null {
    return this.live.get(id)?.logApp ?? null;
  }

  /** Follow `appId`'s logs on the device (replaces the app followed before). */
  async followApp(id: string, appId: string): Promise<void> {
    const l = this.liveOf(id);
    if (l.logApp === appId && l.logStop) return;
    l.logStop?.stop();
    l.logStop = null;
    l.logApp = appId;
    l.ring.clear();
    l.logStop = await this.backend(id).logs(id, appId, (e) => l.ring.push(e));
  }

  async launch(id: string, appId: string): Promise<void> {
    // Follow first, so the app's first lines land in the ring.
    await this.followApp(id, appId).catch(() => {});
    await this.backend(id).launch(id, appId);
  }

  // ---- sessions ---------------------------------------------------------

  /** Attach a device to a session and make it the session's active one. */
  attachToSession(sessionId: string, id: string): void {
    const ids = (this.sessionDevices.get(sessionId) ?? []).filter((d) => d !== id);
    this.sessionDevices.set(sessionId, [id, ...ids]);
  }

  /** The tab stopped showing it: the session lets the device go. */
  releaseFromSession(sessionId: string, id: string): void {
    const ids = (this.sessionDevices.get(sessionId) ?? []).filter((d) => d !== id);
    if (ids.length) this.sessionDevices.set(sessionId, ids);
    else this.sessionDevices.delete(sessionId);
  }

  /** Make an attached device the session's active one (the user clicked its tab). */
  activate(sessionId: string, id: string): void {
    const ids = this.sessionDevices.get(sessionId);
    if (ids?.includes(id)) this.attachToSession(sessionId, id);
  }

  sessionDeviceIds(sessionId: string): string[] {
    return [...(this.sessionDevices.get(sessionId) ?? [])];
  }

  isAttachedTo(sessionId: string, id: string): boolean {
    return this.sessionDevices.get(sessionId)?.includes(id) ?? false;
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.live.keys()].map((id) => this.detach(id)));
    await Promise.all(Object.values(this.backends).map((b) => b?.dispose()));
  }
}
