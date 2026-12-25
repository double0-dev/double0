import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import {
  DeviceError,
  nativeId,
  type AttachInfo,
  type DeviceBackend,
  type DeviceInfo,
  type EncodedFrame,
  type InstalledApp,
  type LogEntry,
  type Point,
  type StreamHandle,
  type TouchPhase,
  type UiNode,
} from '../device-backend';
import { execAsync, type Exec } from '../ios/helper-build';
import {
  androidDevices,
  crashOwnedBy,
  isPackage,
  parseAdbDevices,
  parseAvdList,
  parseAvdName,
  parseLogcatLine,
  parsePackages,
  parseUiautomator,
  shellQuote,
  type AdbDevice,
} from './adb';
import {
  ANDROID_BUTTONS,
  DeviceMessageReader,
  getClipboardMessage,
  keycodeMessage,
  keycodeOfUsage,
  metaOfUsage,
  resetVideoMessage,
  scanFileMessage,
  ScrcpyVideoReader,
  serverArgs,
  setClipboardMessage,
  textMessage,
  touchMessage,
} from './scrcpy-protocol';
import { findAndroidSdk, noSdkReason, type AndroidSdk } from './sdk';
import { androidConfigureArgs, type DeviceSetting } from '../configure';

/**
 * Android devices:
 * the user's adb, and the bundled scrcpy server pushed to the device for the
 * screen and input. Emulators and phones are the same backend; an AVD that
 * is not running boots without a window.
 */

const JAR_ON_DEVICE = '/data/local/tmp/double0-scrcpy.jar';
const TYPABLE = /^[\x20-\x7e]*$/;

type Session = {
  serial: string;
  server: ChildProcess;
  video: net.Socket;
  control: net.Socket;
  port: number;
  width: number;
  height: number;
  clipboard: string;
  clipboardWaiters: ((t: string) => void)[];
  clipSeq: bigint;
  /** HID modifiers held (key down / up), as META_* bits. */
  meta: number;
  closed: boolean;
};

export type AndroidBackendOptions = {
  /** The bundled server jar and its pinned sha256. */
  jarPath: string;
  jarSha256: string;
  findAdbOnPath: () => Promise<string | null>;
  exec?: Exec;
  log?: (line: string) => void;
};

export class AndroidBackend implements DeviceBackend {
  readonly platform = 'android' as const;
  private sdk: AndroidSdk | null = null;
  private readonly exec: Exec;
  private readonly sessions = new Map<string, Promise<Session>>();
  private jarChecked = false;

  constructor(private readonly opts: AndroidBackendOptions) {
    this.exec = opts.exec ?? execAsync;
  }

  async available(): Promise<{ ok: true } | { ok: false; reason: string }> {
    this.sdk ??= await findAndroidSdk({
      env: process.env,
      platform: process.platform,
      home: homedir(),
      exists: existsSync,
      adbOnPath: this.opts.findAdbOnPath,
    });
    if (!this.sdk)
      return { ok: false, reason: noSdkReason(process.platform, homedir(), process.env) };
    return { ok: true };
  }

  private async adbPath(): Promise<string> {
    const a = await this.available();
    if (!a.ok) throw new DeviceError(a.reason, 'ENOSDK');
    return (this.sdk as AndroidSdk).adb;
  }

  private async adb(args: string[], timeoutMs = 30_000): Promise<string> {
    const res = await this.exec(await this.adbPath(), args, { timeoutMs });
    if (res.code !== 0)
      throw new DeviceError(
        `adb ${args
          .filter((a) => a !== '-s')
          .slice(1, 3)
          .join(' ')} failed: ${(res.stderr || res.stdout).trim().split('\n').pop() ?? ''}`,
        'EADB',
      );
    return res.stdout;
  }

  async list(): Promise<DeviceInfo[]> {
    if (!(await this.available()).ok) return [];
    const adb = (this.sdk as AndroidSdk).adb;
    const devs = parseAdbDevices(
      (await this.exec(adb, ['devices', '-l'], { timeoutMs: 10_000 })).stdout,
    );
    const running = await Promise.all(
      devs.map(async (d) => {
        let avd: string | null = null;
        let os: string | undefined;
        if (d.state === 'device') {
          if (d.emulator)
            avd = parseAvdName(
              (await this.exec(adb, ['-s', d.serial, 'emu', 'avd', 'name'], { timeoutMs: 5_000 }))
                .stdout,
            );
          const v = (
            await this.exec(adb, ['-s', d.serial, 'shell', 'getprop', 'ro.build.version.release'], {
              timeoutMs: 5_000,
            })
          ).stdout.trim();
          if (/^[\w.]+$/.test(v)) os = `Android ${v}`;
        }
        return { ...d, avd, os };
      }),
    );
    let avds: string[] = [];
    const emulator = this.sdk?.emulator;
    if (emulator)
      avds = parseAvdList(
        (await this.exec(emulator, ['-list-avds'], { timeoutMs: 10_000 })).stdout,
      );
    return androidDevices(running, avds);
  }

  /** The adb serial of a device id (an AVD's running emulator), or a DeviceError. */
  private async serialOf(id: string): Promise<string> {
    const n = nativeId(id);
    if (!n.startsWith('avd:')) {
      if (!/^[\w.:-]{1,120}$/.test(n)) throw new DeviceError('Not an Android device id', 'EINVAL');
      return n;
    }
    const avd = n.slice(4);
    const adb = await this.adbPath();
    for (const d of parseAdbDevices(
      (await this.exec(adb, ['devices'], { timeoutMs: 10_000 })).stdout,
    )) {
      if (!d.emulator || d.state !== 'device') continue;
      const name = parseAvdName(
        (await this.exec(adb, ['-s', d.serial, 'emu', 'avd', 'name'], { timeoutMs: 5_000 })).stdout,
      );
      if (name === avd) return d.serial;
    }
    throw new DeviceError(
      `${avd.replace(/_/g, ' ')} is not running - start it first`,
      'ENOTRUNNING',
    );
  }

  /** The adb serial a command line passes (`ANDROID_SERIAL`, `adb -s`). */
  runTarget(id: string): Promise<string> {
    return this.serialOf(id);
  }

  async boot(id: string): Promise<void> {
    const n = nativeId(id);
    if (!n.startsWith('avd:')) return; // a phone is on or it is not listed
    const avd = n.slice(4);
    if (!/^[A-Za-z0-9._-]+$/.test(avd)) throw new DeviceError('Not an AVD name', 'EINVAL');
    try {
      await this.serialOf(id);
      return; // already running
    } catch {
      // start it below
    }
    const emulator = this.sdk?.emulator;
    if (!emulator)
      throw new DeviceError(
        'The Android emulator is not installed (Android Studio › SDK Manager)',
        'ENOEMULATOR',
      );
    // No window: the device tab is the view. Detached, so it outlives this
    // app the way an emulator started from Android Studio does.
    const child = spawn(emulator, [`@${avd}`, '-no-window', '-no-audio', '-no-boot-anim'], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    const deadline = Date.now() + 180_000;
    for (;;) {
      await new Promise((r) => setTimeout(r, 2_000));
      try {
        const serial = await this.serialOf(id);
        const done = (
          await this.exec(
            await this.adbPath(),
            ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'],
            { timeoutMs: 5_000 },
          )
        ).stdout.trim();
        if (done === '1') return;
      } catch {
        // not up yet
      }
      if (Date.now() > deadline) throw new DeviceError(`${avd} did not boot in 3 minutes`, 'EBOOT');
    }
  }

  async shutdown(id: string): Promise<void> {
    if (!nativeId(id).startsWith('avd:'))
      throw new DeviceError('A phone is not shut down from here', 'EUNSUPPORTED');
    const serial = await this.serialOf(id).catch(() => null);
    if (!serial) return; // not running
    await this.detach(id);
    await this.adb(['-s', serial, 'emu', 'kill'], 30_000);
  }

  private checkJar(): void {
    if (this.jarChecked) return;
    if (!existsSync(this.opts.jarPath))
      throw new DeviceError('This build ships without the Android screen server.', 'ENOSERVER');
    const sum = createHash('sha256').update(readFileSync(this.opts.jarPath)).digest('hex');
    if (sum !== this.opts.jarSha256)
      throw new DeviceError(
        'The Android screen server does not match its pinned hash - refusing to run it.',
        'EJARHASH',
      );
    this.jarChecked = true;
  }

  /** The started session of each device, once its start resolved. */
  private readonly live = new Map<string, Session>();

  private session(id: string): Promise<Session> {
    // A session whose server died is never handed out again.
    if (this.live.get(id)?.closed) {
      this.live.delete(id);
      this.sessions.delete(id);
    }
    let s = this.sessions.get(id);
    if (!s) {
      const started = this.start(id);
      s = started;
      this.sessions.set(id, started);
      started.then(
        (x) => {
          if (this.sessions.get(id) === started) this.live.set(id, x);
        },
        () => {
          if (this.sessions.get(id) === started) this.sessions.delete(id);
        },
      );
    }
    return s;
  }

  private async start(id: string): Promise<Session> {
    this.checkJar();
    const serial = await this.serialOf(id);
    const adb = await this.adbPath();
    await this.adb(['-s', serial, 'push', this.opts.jarPath, JAR_ON_DEVICE], 60_000);
    const scid = (randomBytes(4).readUInt32BE(0) & 0x7fffffff).toString(16).padStart(8, '0');
    const port = Number(
      (await this.adb(['-s', serial, 'forward', 'tcp:0', `localabstract:scrcpy_${scid}`])).trim(),
    );
    if (!Number.isInteger(port) || port <= 0)
      throw new DeviceError('adb forward gave no port', 'EADB');
    const server = spawn(
      adb,
      [
        '-s',
        serial,
        'shell',
        `CLASSPATH=${JAR_ON_DEVICE}`,
        'app_process',
        '/',
        'com.genymobile.scrcpy.Server',
        ...serverArgs(scid),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    server.stdout?.on('data', (d: Buffer) =>
      this.opts.log?.(`[scrcpy ${serial}] ${String(d).trimEnd()}`),
    );
    server.stderr?.on('data', (d: Buffer) =>
      this.opts.log?.(`[scrcpy ${serial}] ${String(d).trimEnd()}`),
    );
    const cleanup = (): void => {
      server.kill('SIGTERM');
      void this.exec(adb, ['-s', serial, 'forward', '--remove', `tcp:${port}`], {
        timeoutMs: 5_000,
      });
    };
    try {
      const connect = (): Promise<net.Socket> =>
        new Promise((resolve, reject) => {
          const s = net.connect(port, '127.0.0.1');
          s.once('connect', () => resolve(s));
          s.once('error', reject);
        });
      // The forward accepts before the server listens: a socket that gets no
      // dummy byte is closed and retried.
      let video: net.Socket | null = null;
      let first: Buffer | null = null;
      for (let i = 0; i < 50 && !video; i++) {
        await new Promise((r) => setTimeout(r, 200));
        const s = await connect().catch(() => null);
        if (!s) continue;
        const b = await new Promise<Buffer | null>((resolve) => {
          s.once('data', resolve);
          s.once('close', () => resolve(null));
          setTimeout(() => resolve(null), 1_500);
        });
        if (b && b[0] === 0) {
          video = s;
          first = b.subarray(1);
        } else s.destroy();
      }
      if (!video) throw new DeviceError('The Android screen server did not start', 'ESERVER');
      const control = await connect();
      const reader = new ScrcpyVideoReader();
      const session: Session = {
        serial,
        server,
        video,
        control,
        port,
        width: 0,
        height: 0,
        clipboard: '',
        clipboardWaiters: [],
        clipSeq: 1n,
        meta: 0,
        closed: false,
      };
      let sized!: () => void;
      const gotSize = new Promise<void>((r) => (sized = r));
      const onVideo = (chunk: Buffer): void => {
        let events;
        try {
          events = reader.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        } catch (e) {
          this.opts.log?.(`[scrcpy ${serial}] video broken: ${String(e)}`);
          video?.destroy();
          return;
        }
        for (const e of events) {
          if (e.kind === 'session') {
            session.width = e.width;
            session.height = e.height;
            sized();
          } else {
            const frame = { seq: this.nextSeq(id), key: e.key, config: e.config, data: e.data };
            // The server sends its codec config once a session: kept for a
            // watcher that comes later (stream() hands it over first).
            if (e.config) this.configs.set(id, frame);
            this.frameSinks.get(id)?.(frame);
          }
        }
      };
      if (first?.length) onVideo(first);
      video.on('data', onVideo);
      const msgs = new DeviceMessageReader();
      control.on('data', (chunk: Buffer) => {
        try {
          for (const m of msgs.push(
            new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
          )) {
            if (m.kind === 'clipboard') {
              session.clipboard = m.text;
              for (const w of session.clipboardWaiters.splice(0)) w(m.text);
            }
          }
        } catch {
          control.destroy();
        }
      });
      const startedAt = Date.now();
      const end = (): void => {
        if (session.closed) return;
        session.closed = true;
        if (this.live.get(id) === session) {
          this.live.delete(id);
          this.sessions.delete(id);
        }
        video?.destroy();
        control.destroy();
        cleanup();
        // Died under a watcher (another server on the device, a crash): start
        // again, or the tab shows its last frame for good while clicks start
        // a server whose video went nowhere (the "frozen" emulator, 2026-11-30).
        if (this.frameSinks.has(id)) this.restartLater(id, Date.now() - startedAt);
      };
      video.on('close', end);
      control.on('close', end);
      server.once('exit', end);
      await Promise.race([gotSize, new Promise((r) => setTimeout(r, 10_000))]);
      if (!session.width)
        throw new DeviceError('The Android screen server sent no screen size', 'ESERVER');
      return session;
    } catch (e) {
      cleanup();
      throw e;
    }
  }

  /** Frames go to the device's watcher, whichever server session is live now. */
  private readonly frameSinks = new Map<string, (f: EncodedFrame) => void>();
  /** Each device's last codec config: a session started before anyone watched sent it to nobody. */
  private readonly configs = new Map<string, EncodedFrame>();
  /** One sequence per device across server restarts (the decoder's timestamps). */
  private readonly seqs = new Map<string, number>();
  private readonly restarts = new Map<
    string,
    { tries: number; timer: ReturnType<typeof setTimeout> | null }
  >();
  private disposed = false;

  private nextSeq(id: string): number {
    const n = (this.seqs.get(id) ?? 0) + 1;
    this.seqs.set(id, n);
    return n;
  }

  /** Start a dead session again for its watcher: after 1 s, then 2, 4 - five tries in a row at most. */
  private restartLater(id: string, livedMs: number): void {
    if (this.disposed) return;
    const r = this.restarts.get(id) ?? { tries: 0, timer: null };
    // A session that ran a while was a good one: count afresh.
    if (livedMs > 30_000) r.tries = 0;
    if (r.timer || r.tries >= 5) return;
    const delay = 1_000 * 2 ** Math.min(r.tries, 3);
    r.tries++;
    r.timer = setTimeout(() => {
      r.timer = null;
      if (!this.frameSinks.has(id) || this.disposed) return;
      this.opts.log?.(`[scrcpy] restarting the screen of ${id} (try ${r.tries})`);
      void this.session(id).then(
        (s) => {
          try {
            this.send(s, resetVideoMessage());
          } catch {
            // closed again: its own end schedules the next try
          }
        },
        () => this.restartLater(id, 0),
      );
    }, delay);
    this.restarts.set(id, r);
  }

  private send(s: Session, msg: Uint8Array): void {
    if (s.closed) throw new DeviceError('The device connection closed', 'ECLOSED');
    s.control.write(msg);
  }

  async attach(id: string): Promise<AttachInfo> {
    const s = await this.session(id);
    return {
      pixelWidth: s.width,
      pixelHeight: s.height,
      capabilities: {
        input: true,
        tree: true,
        rotate: false,
        clipboard: true,
        buttons: ['back', 'home', 'app-switcher', 'lock', 'volume-down', 'volume-up'],
        logs: true,
        pinch: true,
      },
    };
  }

  async detach(id: string): Promise<void> {
    // Let go on purpose: no restart.
    this.frameSinks.delete(id);
    this.configs.delete(id);
    const r = this.restarts.get(id);
    if (r?.timer) clearTimeout(r.timer);
    this.restarts.delete(id);
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    this.live.delete(id);
    const session = await s.catch(() => null);
    if (!session) return;
    session.closed = true;
    session.video.destroy();
    session.control.destroy();
    session.server.kill('SIGTERM');
    void this.exec(
      await this.adbPath(),
      ['-s', session.serial, 'forward', '--remove', `tcp:${session.port}`],
      { timeoutMs: 5_000 },
    );
  }

  async stream(id: string, onFrame: (frame: EncodedFrame) => void): Promise<StreamHandle> {
    this.frameSinks.set(id, onFrame);
    await this.session(id);
    // A session an agent's `d0 device` started before this watcher came sent
    // its config to nobody; without it no keyframe decodes.
    const config = this.configs.get(id);
    if (config) onFrame({ ...config, seq: this.nextSeq(id) });
    return {
      // Whichever session is live by then (a restarted one included).
      keyframe: () => {
        void this.session(id)
          .then((s) => this.send(s, resetVideoMessage()))
          .catch(() => {});
      },
      // The video keeps flowing (the server has no pause); frames nobody
      // watches are dropped here.
      stop: () => {
        if (this.frameSinks.get(id) === onFrame) this.frameSinks.delete(id);
      },
    };
  }

  async touch(id: string, phase: TouchPhase, x: number, y: number): Promise<void> {
    const s = await this.session(id);
    this.send(s, touchMessage(phase, x, y, s.width, s.height));
  }

  async pinch(id: string, phase: TouchPhase, a: Point, b: Point): Promise<void> {
    const s = await this.session(id);
    // Two fingers of their own ids (0 and 1): Android reads one gesture.
    this.send(s, touchMessage(phase, a.x, a.y, s.width, s.height, 0n));
    this.send(s, touchMessage(phase, b.x, b.y, s.width, s.height, 1n));
  }

  async swipe(id: string, from: Point, to: Point, durationMs: number): Promise<void> {
    const s = await this.session(id);
    const steps = Math.max(4, Math.round(durationMs / 16));
    this.send(s, touchMessage('down', from.x, from.y, s.width, s.height));
    for (let i = 1; i <= steps; i++) {
      await new Promise((r) => setTimeout(r, durationMs / steps));
      const t = i / steps;
      this.send(
        s,
        touchMessage(
          'move',
          from.x + (to.x - from.x) * t,
          from.y + (to.y - from.y) * t,
          s.width,
          s.height,
        ),
      );
    }
    this.send(s, touchMessage('up', to.x, to.y, s.width, s.height));
  }

  async key(id: string, usage: number, down?: boolean): Promise<void> {
    const s = await this.session(id);
    const meta = metaOfUsage(usage);
    // A modifier is held as state; the key it modifies carries it.
    if (meta && down !== undefined) {
      s.meta = down ? s.meta | meta : s.meta & ~meta;
      return;
    }
    const code = keycodeOfUsage(usage);
    if (code === null) return;
    if (down !== false) this.send(s, keycodeMessage('down', code, s.meta));
    if (down !== true) this.send(s, keycodeMessage('up', code, s.meta));
  }

  async text(id: string, text: string): Promise<void> {
    const s = await this.session(id);
    const lines = text.split('\n');
    const enter = keycodeOfUsage(0x28) as number;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line) {
        if (TYPABLE.test(line))
          for (let at = 0; at < line.length; at += 280)
            this.send(s, textMessage(line.slice(at, at + 280)));
        else await this.setClipboard(id, line, true);
      }
      if (i < lines.length - 1) {
        this.send(s, keycodeMessage('down', enter));
        this.send(s, keycodeMessage('up', enter));
      }
    }
  }

  async button(id: string, name: string): Promise<void> {
    const code = ANDROID_BUTTONS[name];
    if (code === undefined) throw new DeviceError(`No "${name}" button on Android`, 'EUNSUPPORTED');
    const s = await this.session(id);
    this.send(s, keycodeMessage('down', code));
    this.send(s, keycodeMessage('up', code));
  }

  async setClipboard(id: string, text: string, paste: boolean): Promise<void> {
    const s = await this.session(id);
    this.send(s, setClipboardMessage(s.clipSeq++, text, paste));
  }

  async getClipboard(id: string): Promise<string> {
    const s = await this.session(id);
    const answer = new Promise<string>((resolve) => {
      s.clipboardWaiters.push(resolve);
      setTimeout(() => resolve(s.clipboard), 2_000);
    });
    this.send(s, getClipboardMessage());
    return answer;
  }

  async tree(id: string): Promise<UiNode> {
    const serial = await this.serialOf(id);
    // uiautomator fails while the screen animates ("could not get idle
    // state"): a few tries, a moment apart.
    let last = '';
    for (let i = 0; i < 3; i++) {
      const res = await this.exec(
        await this.adbPath(),
        ['-s', serial, 'exec-out', 'uiautomator', 'dump', '/dev/tty'],
        { timeoutMs: 20_000 },
      );
      const tree = parseUiautomator(res.stdout);
      if (tree) return tree;
      last = (res.stderr || res.stdout).trim().split('\n').pop() ?? '';
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new DeviceError(`The screen tree could not be read: ${last}`, 'ETREE');
  }

  async screenshot(id: string): Promise<Buffer> {
    const serial = await this.serialOf(id);
    const adb = await this.adbPath();
    return new Promise((resolve, reject) => {
      const p = spawn(adb, ['-s', serial, 'exec-out', 'screencap', '-p'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const parts: Buffer[] = [];
      p.stdout?.on('data', (d: Buffer) => parts.push(d));
      const timer = setTimeout(() => p.kill('SIGKILL'), 20_000);
      p.once('exit', (code) => {
        clearTimeout(timer);
        const png = Buffer.concat(parts);
        if (code === 0 && png.subarray(0, 4).toString('hex') === '89504e47') resolve(png);
        else reject(new DeviceError('The device gave no screenshot', 'ESCREENSHOT'));
      });
      p.once('error', reject);
    });
  }

  async install(id: string, path: string): Promise<void> {
    if (!/\.apk$/i.test(path))
      throw new DeviceError('An Android device installs an .apk', 'EINVAL');
    const serial = await this.serialOf(id);
    await this.adb(['-s', serial, 'install', '-r', path], 300_000);
  }

  async launch(id: string, appId: string): Promise<void> {
    if (!isPackage(appId)) throw new DeviceError('Not a package name', 'EINVAL');
    const serial = await this.serialOf(id);
    // Restart: stop a running copy, then start its launcher activity.
    await this.adb(['-s', serial, 'shell', 'am', 'force-stop', appId]);
    const out = await this.adb([
      '-s',
      serial,
      'shell',
      'monkey',
      '-p',
      appId,
      '-c',
      'android.intent.category.LAUNCHER',
      '1',
    ]);
    if (/No activities found|monkey aborted/i.test(out))
      throw new DeviceError(`${appId} has no launcher activity`, 'ELAUNCH');
  }

  async configure(id: string, setting: DeviceSetting): Promise<void> {
    const serial = await this.serialOf(id);
    const steps = androidConfigureArgs(serial, setting, serial.startsWith('emulator-'));
    if ('error' in steps) throw new DeviceError(steps.error, 'EUNSUPPORTED');
    for (const args of steps) await this.adb(args);
  }

  async openUrl(id: string, url: string): Promise<void> {
    const serial = await this.serialOf(id);
    await this.adb([
      '-s',
      serial,
      'shell',
      'am',
      'start',
      '-a',
      'android.intent.action.VIEW',
      '-d',
      shellQuote(url),
    ]);
  }

  async apps(id: string): Promise<InstalledApp[]> {
    const serial = await this.serialOf(id);
    const mine = parsePackages(
      await this.adb(['-s', serial, 'shell', 'pm', 'list', 'packages', '-3']),
    );
    const all = parsePackages(await this.adb(['-s', serial, 'shell', 'pm', 'list', 'packages']));
    const own = new Set(mine);
    return [
      ...mine.map((p) => ({ id: p, name: p })),
      ...all.filter((p) => !own.has(p)).map((p) => ({ id: p, name: p, system: true })),
    ];
  }

  async addMedia(id: string, paths: string[]): Promise<void> {
    const s = await this.session(id);
    for (const p of paths) {
      const name = basename(p).replace(/[^\w.-]/g, '_');
      const dest = `/sdcard/Pictures/${name}`;
      await this.adb(['-s', s.serial, 'push', p, dest], 120_000);
      this.send(s, scanFileMessage(dest));
    }
  }

  async logs(
    id: string,
    appId: string,
    onEntry: (entry: LogEntry) => void,
  ): Promise<{ stop(): void }> {
    if (!isPackage(appId)) throw new DeviceError('Not a package name', 'EINVAL');
    const serial = await this.serialOf(id);
    const adb = await this.adbPath();
    let stopped = false;
    let child: ChildProcess | null = null;
    let pid: string | null = null;
    // The app's own lines follow its pid, starting with its last 200 (an idle
    // app's panel is not blank); the pid is read again while the
    // app is not running or restarted, so the log follows a relaunch.
    const follow = async (): Promise<void> => {
      if (stopped) return;
      const now =
        (await this.exec(adb, ['-s', serial, 'shell', 'pidof', appId], { timeoutMs: 5_000 })).stdout
          .trim()
          .split(/\s+/)[0] ?? '';
      if (/^\d+$/.test(now) && now !== pid) {
        child?.kill('SIGTERM');
        pid = now;
        child = spawn(
          adb,
          ['-s', serial, 'logcat', '-v', 'threadtime', '-T', '200', `--pid=${now}`],
          { stdio: ['ignore', 'pipe', 'ignore'] },
        );
        pipeLines(child, (line) => {
          const e = parseLogcatLine(line);
          if (e)
            onEntry({ ts: e.ts, level: e.level, source: 'app-output', tag: e.tag, text: e.text });
        });
      }
    };
    await follow();
    const timer = setInterval(() => void follow().catch(() => {}), 2_000);
    // Crashes and ANRs land in the crash buffer / the system log, not the pid's.
    const crashes = spawn(
      adb,
      ['-s', serial, 'logcat', '-v', 'threadtime', '-T', '1', '-b', 'crash'],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    // A block opens at `FATAL EXCEPTION` (or an ANR line) and is the followed
    // app's only once a line names it exactly: the crash buffer holds every
    // app's crashes.
    let crash: { entry: LogEntry; owned: boolean } | null = null;
    let crashTimer: ReturnType<typeof setTimeout> | null = null;
    const flushCrash = (): void => {
      if (crash?.owned) onEntry(crash.entry);
      crash = null;
    };
    pipeLines(crashes, (line) => {
      const e = parseLogcatLine(line);
      if (!e) return;
      const opens = /^FATAL EXCEPTION/.test(e.text) || /^ANR in /.test(e.text);
      if (opens) {
        flushCrash();
        crash = {
          entry: { ts: e.ts, level: 'fault', source: 'crash', tag: appId, text: e.text },
          owned: crashOwnedBy(e.text, appId),
        };
      } else if (crash) {
        crash.entry.text += `\n  ${e.text}`;
        if (crashOwnedBy(e.text, appId)) crash.owned = true;
      } else return;
      if (crashTimer) clearTimeout(crashTimer);
      crashTimer = setTimeout(flushCrash, 300);
    });
    return {
      stop: () => {
        stopped = true;
        clearInterval(timer);
        child?.kill('SIGTERM');
        crashes.kill('SIGTERM');
      },
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.sessions.keys()].map((id) => this.detach(id)));
  }
}

function pipeLines(child: ChildProcess, onLine: (line: string) => void): void {
  let buf = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (d: string) => {
    buf += d;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      onLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
    if (buf.length > 1 << 20) buf = '';
  });
}

export type { AdbDevice };
