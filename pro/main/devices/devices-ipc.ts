import {
  MessageChannelMain,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron';
import { isAbsolute } from 'node:path';
import { isTrustedSender } from '@main/ipc-util';
import type { FeatureRegistrar } from '@main/pro-ipc';
import { checkPoint, DeviceError, nativeId, platformOf, type TouchPhase } from './device-backend';
import { parseLevel } from './device-logs';
import type { DeviceManager } from './device-manager';
import { parseSetting } from './configure';
import type { OutFrame } from './frame-fanout';

/**
 * The device tab's IPC,
 * all through `ctx.ipcFor('devices')`. Frames do not ride IPC: a
 * subscribe hands the window one end of a `MessageChannelMain`, which the
 * preload passes on to the page; acks come back over the same port.
 * High-rate input (touch, key) is fire-and-forget through the registrar's `on`.
 */

/** Every channel this module registers (teardown removes them; ipc-channels.test.ts reads it). */
export const CHANNELS = [
  'devices:availability',
  'devices:list',
  'devices:boot',
  'devices:shutdown',
  'devices:attach',
  'devices:release',
  'devices:activate',
  'devices:subscribe',
  'devices:unsubscribe',
  'devices:text',
  'devices:button',
  'devices:swipe',
  'devices:paste',
  'devices:copy',
  'devices:screenshot',
  'devices:install',
  'devices:launch',
  'devices:followApp',
  'devices:runTarget',
  'devices:apps',
  'devices:tree',
  'devices:configure',
  'devices:openUrl',
  'devices:addMedia',
  'devices:logs',
  'devices:watchLogs',
  'devices:unwatchLogs',
  // Fire-and-forget (`on`): high-rate input.
  'devices:touch',
  'devices:key',
  'devices:pinch',
] as const;

const SEND_CHANNELS = ['devices:touch', 'devices:key', 'devices:pinch'] as const;

type Err = { error: string; code?: string };

const isId = (v: unknown): v is string =>
  typeof v === 'string' && v.length < 200 && platformOf(v) !== null;
const isSession = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length < 200;
/** A bundle id / package name: dotted words, nothing a shell or a predicate reads. */
const isAppId = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 255 && /^[A-Za-z][\w-]*(\.[A-Za-z0-9_][\w-]*)+$/.test(v);

function fail(e: unknown): Err {
  if (e instanceof DeviceError) return { error: e.message, code: e.code };
  return { error: e instanceof Error ? e.message : String(e) };
}

async function guard<T>(f: () => Promise<T>): Promise<T | Err> {
  try {
    return await f();
  } catch (e) {
    return fail(e);
  }
}

const UNTRUSTED: Err = { error: 'Untrusted sender', code: 'EUNTRUSTED' };
const BAD: Err = { error: 'Invalid arguments', code: 'EINVAL' };

export type DevicesIpcDeps = {
  manager: DeviceManager;
  /** The local path a dropped / named file may come from (the renderer never reads bytes). */
  log?: (line: string) => void;
};

export function registerDevicesIpc(ipc: FeatureRegistrar, deps: DevicesIpcDeps): () => void {
  const { manager } = deps;
  /** wcId -> device id -> the window's stream subscription. */
  const subs = new Map<number, Map<string, { remove(): void; close(): void }>>();
  /** wcId -> device id -> log watch. */
  const logWatches = new Map<number, Map<string, () => void>>();
  const tracked = new Set<number>();

  const track = (wc: WebContents): void => {
    if (tracked.has(wc.id)) return;
    tracked.add(wc.id);
    const id = wc.id;
    wc.once('destroyed', () => {
      tracked.delete(id);
      for (const s of subs.get(id)?.values() ?? []) s.close();
      subs.delete(id);
      for (const off of logWatches.get(id)?.values() ?? []) off();
      logWatches.delete(id);
    });
  };

  const handle = (
    channel: (typeof CHANNELS)[number],
    f: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
  ): void => {
    ipc.handle(channel, (e, ...args: unknown[]) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      return f(e, ...args);
    });
  };

  handle('devices:availability', () => guard(() => manager.availability()));
  handle('devices:list', () => guard(async () => ({ devices: await manager.list() })));
  handle('devices:boot', (_e, id) =>
    isId(id) ? guard(async () => (await manager.boot(id), { ok: true })) : BAD,
  );
  handle('devices:shutdown', (_e, id) =>
    isId(id) ? guard(async () => (await manager.shutdown(id), { ok: true })) : BAD,
  );
  handle('devices:attach', (_e, sessionId, id) => {
    if (!isSession(sessionId) || !isId(id)) return BAD;
    return guard(async () => {
      const info = await manager.attach(id);
      manager.attachToSession(sessionId, id);
      return { ok: true, ...info, logApp: manager.logApp(id) };
    });
  });
  handle('devices:release', (_e, sessionId, id) => {
    if (!isSession(sessionId) || !isId(id)) return BAD;
    manager.releaseFromSession(sessionId, id);
    return { ok: true };
  });
  handle('devices:activate', (_e, sessionId, id) => {
    if (!isSession(sessionId) || !isId(id)) return BAD;
    manager.activate(sessionId, id);
    return { ok: true };
  });

  handle('devices:subscribe', (e, id) => {
    if (!isId(id)) return BAD;
    const wc = e.sender;
    track(wc);
    return guard(async () => {
      subs.get(wc.id)?.get(id)?.close();
      const { port1, port2 } = new MessageChannelMain();
      let closed = false;
      const handleRef: { current: { ack(seq: number): void; remove(): void } | null } = {
        current: null,
      };
      const close = (): void => {
        if (closed) return;
        closed = true;
        handleRef.current?.remove();
        try {
          port1.close();
        } catch {
          // already closed
        }
        const m = subs.get(wc.id);
        if (m?.get(id)?.close === close) m.delete(id);
      };
      port1.on('message', (m) => {
        const d = m.data as { ack?: unknown; keyframe?: unknown } | null;
        if (typeof d?.ack === 'number') handleRef.current?.ack(d.ack);
        // The window's decoder broke: a keyframe now, not at the next interval.
        if (d?.keyframe === true) manager.requestKeyframe(id);
      });
      port1.on('close', close);
      port1.start();
      // Known before the first await: a tab whose stream stops and starts again
      // at once (its effect re-ran) unsubscribes while this subscribe is still
      // in flight - stored only after it, the first subscription was never
      // closed, and the new one could miss a still screen's only keyframe
      // (a Pixel tab stayed on "Waiting for the screen", 2026-12-01).
      let m = subs.get(wc.id);
      if (!m) subs.set(wc.id, (m = new Map()));
      m.set(id, { remove: () => handleRef.current?.remove(), close });
      const h = await manager.subscribe(id, {
        post: (f: OutFrame) => {
          if (closed || wc.isDestroyed()) return;
          port1.postMessage({ seq: f.seq, key: f.key, codec: f.codec, data: f.data });
        },
      });
      handleRef.current = h;
      if (closed) {
        h.remove();
        return { ok: true };
      }
      const info = await manager.attach(id);
      wc.postMessage(
        'devices:port',
        { deviceId: id, width: info.pixelWidth, height: info.pixelHeight },
        [port2],
      );
      return { ok: true };
    });
  });
  handle('devices:unsubscribe', (e, id) => {
    if (!isId(id)) return BAD;
    subs.get(e.sender.id)?.get(id)?.close();
    return { ok: true };
  });

  const on = (
    channel: (typeof SEND_CHANNELS)[number],
    f: (e: IpcMainEvent, payload: Record<string, unknown>) => void,
  ): (() => void) =>
    ipc.on(channel, (e, payload: unknown) => {
      if (!isTrustedSender(e) || typeof payload !== 'object' || payload === null) return;
      try {
        f(e, payload as Record<string, unknown>);
      } catch {
        // a bad payload is dropped
      }
    });

  const offTouch = on('devices:touch', (_e, p) => {
    const phase = p.phase;
    if (!isId(p.id) || (phase !== 'down' && phase !== 'move' && phase !== 'up')) return;
    const { x, y } = checkPoint(p.x, p.y);
    void manager
      .backend(p.id)
      .touch(p.id, phase as TouchPhase, x, y)
      .catch((err: unknown) => deps.log?.(`[devices] touch: ${String(err)}`));
  });
  const offPinch = on('devices:pinch', (_e, p) => {
    const phase = p.phase;
    if (!isId(p.id) || (phase !== 'down' && phase !== 'move' && phase !== 'up')) return;
    const a = checkPoint((p.a as { x?: unknown })?.x, (p.a as { y?: unknown })?.y);
    const b = checkPoint((p.b as { x?: unknown })?.x, (p.b as { y?: unknown })?.y);
    const backend = manager.backend(p.id);
    void backend
      .pinch?.(p.id, phase as TouchPhase, a, b)
      .catch((err: unknown) => deps.log?.(`[devices] pinch: ${String(err)}`));
  });
  const offKey = on('devices:key', (_e, p) => {
    if (!isId(p.id) || typeof p.usage !== 'number' || !Number.isInteger(p.usage)) return;
    if (p.usage < 0 || p.usage > 0xffff) return;
    const down = typeof p.down === 'boolean' ? p.down : undefined;
    void manager
      .backend(p.id)
      .key(p.id, p.usage, down)
      .catch((err: unknown) => deps.log?.(`[devices] key: ${String(err)}`));
  });

  handle('devices:text', (_e, id, text) => {
    if (!isId(id) || typeof text !== 'string' || text.length > 10_000) return BAD;
    return guard(async () => (await manager.backend(id).text(id, text), { ok: true }));
  });
  handle('devices:button', (_e, id, name) => {
    if (!isId(id) || typeof name !== 'string' || name.length > 40) return BAD;
    return guard(async () => (await manager.backend(id).button(id, name), { ok: true }));
  });
  handle('devices:swipe', (_e, id, from, to, durationMs) => {
    if (!isId(id) || typeof from !== 'object' || typeof to !== 'object' || !from || !to) return BAD;
    return guard(async () => {
      const a = checkPoint((from as { x: unknown }).x, (from as { y: unknown }).y);
      const b = checkPoint((to as { x: unknown }).x, (to as { y: unknown }).y);
      const ms = typeof durationMs === 'number' ? Math.min(Math.max(durationMs, 50), 3_000) : 250;
      await manager.backend(id).swipe(id, a, b, ms);
      return { ok: true };
    });
  });
  handle('devices:paste', (_e, id, text) => {
    if (!isId(id) || typeof text !== 'string' || text.length > 1_000_000) return BAD;
    return guard(
      async () => (await manager.backend(id).setClipboard(id, text, true), { ok: true }),
    );
  });
  handle('devices:copy', (_e, id) => {
    if (!isId(id)) return BAD;
    return guard(async () => ({ text: await manager.backend(id).getClipboard(id) }));
  });
  handle('devices:screenshot', (_e, id) => {
    if (!isId(id)) return BAD;
    return guard(async () => ({
      png: (await manager.backend(id).screenshot(id)).toString('base64'),
    }));
  });
  handle('devices:install', (_e, id, path) => {
    if (!isId(id) || typeof path !== 'string' || !isAbsolute(path)) return BAD;
    return guard(async () => (await manager.backend(id).install(id, path), { ok: true }));
  });
  handle('devices:launch', (_e, id, appId) => {
    if (!isId(id) || typeof appId !== 'string' || appId.length > 255) return BAD;
    return guard(async () => (await manager.launch(id, appId), { ok: true }));
  });
  // A detected run row launched (or will launch) `appId` itself: the tab's
  // logs follow it.
  handle('devices:followApp', (_e, id, appId) => {
    if (!isId(id) || !isAppId(appId)) return BAD;
    return guard(async () => (await manager.followApp(id, appId), { ok: true }));
  });
  // The device a detected run row targets: the session's active one of that
  // platform, else the first running one, else (iOS) the first iPhone that can
  // boot - the run line boots it headless. Null: the line finds its own.
  handle('devices:runTarget', (_e, sessionId, platform) => {
    if (!isSession(sessionId) || (platform !== 'ios' && platform !== 'android')) return BAD;
    return guard(async () => {
      const own = manager.sessionDeviceIds(sessionId).find((d) => platformOf(d) === platform);
      let id = own ?? null;
      if (!id) {
        const list = (await manager.list()).filter((d) => d.platform === platform);
        const pick =
          list.find((d) => d.state === 'booted') ??
          (platform === 'ios'
            ? (list.find((d) => d.state === 'shutdown' && /iPhone/.test(d.name)) ??
              list.find((d) => d.state === 'shutdown'))
            : undefined);
        id = pick?.id ?? null;
      }
      if (!id) return { device: null };
      // An emulator's id names its AVD; a command line needs its serial now.
      const backend = manager.backend(id);
      const target = backend.runTarget
        ? await backend.runTarget(id).catch(() => null)
        : nativeId(id);
      return { device: target ? { id, nativeId: target } : null };
    });
  });
  handle('devices:configure', (_e, id, kind, value) => {
    if (!isId(id)) return BAD;
    const setting = parseSetting(kind, value);
    if ('error' in setting) return { error: setting.error, code: 'EINVAL' };
    return guard(async () => {
      const backend = manager.backend(id);
      if (!backend.configure)
        throw new DeviceError('This device has no settings to change', 'EUNSUPPORTED');
      await backend.configure(id, setting);
      return { ok: true };
    });
  });
  // The screen's elements, for picking one in the tab (it is the user's own
  // view: reading needs no question).
  handle('devices:tree', (_e, id) => {
    if (!isId(id)) return BAD;
    return guard(async () => ({ tree: await manager.backend(id).tree(id) }));
  });
  handle('devices:apps', (_e, id) => {
    if (!isId(id)) return BAD;
    return guard(async () => ({
      apps: await manager.backend(id).apps(id),
      following: manager.logApp(id),
    }));
  });
  handle('devices:openUrl', (_e, id, url) => {
    if (
      !isId(id) ||
      typeof url !== 'string' ||
      url.length > 4_000 ||
      !/^[a-z][a-z0-9+.-]*:/i.test(url)
    )
      return BAD;
    return guard(async () => (await manager.backend(id).openUrl(id, url), { ok: true }));
  });
  handle('devices:addMedia', (_e, id, paths) => {
    if (!isId(id) || !Array.isArray(paths) || paths.length === 0 || paths.length > 50) return BAD;
    if (!paths.every((p) => typeof p === 'string' && isAbsolute(p))) return BAD;
    return guard(
      async () => (await manager.backend(id).addMedia(id, paths as string[]), { ok: true }),
    );
  });

  handle('devices:logs', (_e, id, opts) => {
    if (!isId(id)) return BAD;
    const o = (typeof opts === 'object' && opts ? opts : {}) as Record<string, unknown>;
    const level = o.level === undefined ? undefined : parseLevel(o.level);
    if (level === null) return BAD;
    return guard(async () => {
      if (typeof o.follow === 'string' && o.follow) await manager.followApp(id, o.follow);
      const ring = manager.ring(id);
      const entries = ring.read({
        sinceSeq: typeof o.sinceSeq === 'number' ? o.sinceSeq : undefined,
        level,
        limit: typeof o.limit === 'number' ? Math.min(o.limit, 5_000) : 2_000,
      });
      return { entries, app: manager.logApp(id), lastSeq: ring.lastSeq };
    });
  });
  handle('devices:watchLogs', (e, id) => {
    if (!isId(id)) return BAD;
    const wc = e.sender;
    track(wc);
    let m = logWatches.get(wc.id);
    if (!m) logWatches.set(wc.id, (m = new Map()));
    m.get(id)?.();
    // Batched: a chatty app logs thousands of lines a second.
    let pending: unknown[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = manager.ring(id).subscribe((entry) => {
      pending.push(entry);
      timer ??= setTimeout(() => {
        timer = null;
        const batch = pending;
        pending = [];
        if (!wc.isDestroyed()) wc.send('devices:log', { deviceId: id, entries: batch });
      }, 100);
    });
    m.set(id, () => {
      off();
      if (timer) clearTimeout(timer);
    });
    return { ok: true };
  });
  handle('devices:unwatchLogs', (e, id) => {
    if (!isId(id)) return BAD;
    const m = logWatches.get(e.sender.id);
    m?.get(id)?.();
    m?.delete(id);
    return { ok: true };
  });

  return () => {
    for (const c of CHANNELS)
      if (!(SEND_CHANNELS as readonly string[]).includes(c)) ipc.removeHandler(c);
    offTouch();
    offPinch();
    offKey();
    for (const m of subs.values()) for (const s of m.values()) s.close();
    subs.clear();
    for (const m of logWatches.values()) for (const off of m.values()) off();
    logWatches.clear();
  };
}
