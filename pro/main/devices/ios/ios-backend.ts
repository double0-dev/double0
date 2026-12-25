import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn as ptySpawn } from '@homebridge/node-pty-prebuilt-multiarch';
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
import { FrameReader } from '../frame-envelope';
import {
  ensureHelper,
  execAsync,
  probeToolchain,
  sandboxedCommand,
  SANDBOX_PROFILE,
  type Exec,
  type Toolchain,
} from './helper-build';
import { HelperClient } from './helper-client';
import { crashEntry, parseIps, parseLogStreamLine } from './ios-logs';
import {
  appLogPredicate,
  executableOf,
  isBundleId,
  isUdid,
  parseListApps,
  parseSimctlDevices,
} from './simctl';
import { normalizeIosTree, type IosNode } from './ios-tree';
import { iosConfigureArgs, type DeviceSetting } from '../configure';

/**
 * iOS simulators: the
 * public `xcrun simctl` for everything it can do, and one helper process per
 * attached simulator for frames, input and the accessibility tree. Never
 * Simulator.app: a simulator is booted headless and nothing here opens or
 * activates a window.
 */

const HID = { leftGui: 0xe3, v: 0x19 };
export const IOS_BUTTONS = ['home', 'lock', 'side', 'siri', 'volume-up', 'volume-down'];
/** Text the helper types as HID keys (US layout); anything else is pasted. */
const TYPABLE = /^[\x20-\x7e\n\t]*$/;

type Session = {
  udid: string;
  client: HelperClient;
  attach: AttachInfo & { pointWidth: number; pointHeight: number };
  frameServer: net.Server | null;
  frameDir: string | null;
  onFrame: ((f: EncodedFrame) => void) | null;
};

export type IosBackendOptions = {
  /** `out/main/device/ios-helper` (or `pro/native/ios-helper` in a test). */
  helperSourceDir: string;
  /** `<userData>/device-helper`. */
  cacheRoot: string;
  exec?: Exec;
  log?: (line: string) => void;
  onPreparing?: (line: string | null) => void;
};

export class IosBackend implements DeviceBackend {
  readonly platform = 'ios' as const;
  private readonly exec: Exec;
  private toolchain: Toolchain | null = null;
  private readonly sessions = new Map<string, Promise<Session>>();
  private readonly appOutput = new Map<string, Set<(e: LogEntry) => void>>();
  private readonly consoles = new Map<string, { kill(): void }>();

  constructor(private readonly opts: IosBackendOptions) {
    this.exec = opts.exec ?? execAsync;
  }

  async available(): Promise<{ ok: true } | { ok: false; reason: string }> {
    const probe = await probeToolchain(this.exec);
    if (!probe.ok) return probe;
    this.toolchain = probe.toolchain;
    return { ok: true };
  }

  private async simctl(args: string[], timeoutMs = 60_000): Promise<string> {
    const env = this.toolchain
      ? { ...process.env, DEVELOPER_DIR: this.toolchain.developerDir }
      : undefined;
    const res = await this.exec('/usr/bin/xcrun', ['simctl', ...args], { timeoutMs, env });
    if (res.code !== 0)
      throw new DeviceError(
        `simctl ${args[0]} failed: ${(res.stderr || res.stdout).trim().split('\n').pop() ?? ''}`,
        'ESIMCTL',
      );
    return res.stdout;
  }

  async list(): Promise<DeviceInfo[]> {
    const probe = await this.available();
    if (!probe.ok) return [];
    return parseSimctlDevices(await this.simctl(['list', 'devices', '--json'], 20_000));
  }

  private udid(id: string): string {
    const u = nativeId(id);
    if (!isUdid(u)) throw new DeviceError('Not a simulator id', 'EINVAL');
    return u;
  }

  async boot(id: string): Promise<void> {
    const udid = this.udid(id);
    const res = await this.exec('/usr/bin/xcrun', ['simctl', 'boot', udid], { timeoutMs: 120_000 });
    // Booting a booted device is fine.
    if (res.code !== 0 && !/current state: Booted/i.test(res.stderr))
      throw new DeviceError(
        `The simulator did not boot: ${res.stderr.trim().split('\n').pop()}`,
        'EBOOT',
      );
    await this.simctl(['bootstatus', udid, '-b'], 180_000);
  }

  async shutdown(id: string): Promise<void> {
    const udid = this.udid(id);
    await this.detach(id);
    const res = await this.exec('/usr/bin/xcrun', ['simctl', 'shutdown', udid], {
      timeoutMs: 60_000,
    });
    // Shutting down a shut-down device is fine.
    if (res.code !== 0 && !/current state: Shutdown/i.test(res.stderr))
      throw new DeviceError(
        `The simulator did not shut down: ${res.stderr.trim().split('\n').pop()}`,
        'ESHUTDOWN',
      );
  }

  private session(id: string): Promise<Session> {
    const udid = this.udid(id);
    let s = this.sessions.get(udid);
    if (!s) {
      s = this.startSession(udid);
      this.sessions.set(udid, s);
      s.catch(() => this.sessions.delete(udid));
    }
    return s;
  }

  private async startSession(udid: string): Promise<Session> {
    if (!this.toolchain) {
      const probe = await this.available();
      if (!probe.ok) throw new DeviceError(probe.reason, 'ENOXCODE');
    }
    const toolchain = this.toolchain as Toolchain;
    let binary: string;
    try {
      binary = await ensureHelper({
        sourceDir: this.opts.helperSourceDir,
        cacheRoot: this.opts.cacheRoot,
        toolchain,
        exec: this.exec,
        onProgress: (l) => this.opts.onPreparing?.(l),
      });
    } finally {
      this.opts.onPreparing?.(null);
    }
    const cmd = await sandboxedCommand(
      binary,
      join(this.opts.helperSourceDir, SANDBOX_PROFILE),
      toolchain.developerDir,
    );
    const client = new HelperClient(cmd.command, cmd.args, {
      onStderr: (t) => this.opts.log?.(`[ios-helper ${udid.slice(0, 8)}] ${t.trimEnd()}`),
    });
    try {
      await client.ready();
      const a = await client.call<{
        capabilities?: { input?: boolean; accessibility?: boolean };
        pixelWidth: number;
        pixelHeight: number;
        pointWidth: number;
        pointHeight: number;
        degraded?: { hid?: string | null };
      }>('attach', { udid }, 30_000);
      const session: Session = {
        udid,
        client,
        attach: {
          pixelWidth: a.pixelWidth,
          pixelHeight: a.pixelHeight,
          pointWidth: a.pointWidth,
          pointHeight: a.pointHeight,
          capabilities: {
            input: a.capabilities?.input !== false,
            tree: a.capabilities?.accessibility !== false,
            rotate: false,
            clipboard: true,
            buttons: IOS_BUTTONS,
            logs: true,
          },
          inputNote:
            a.capabilities?.input === false
              ? `Input is not available on this simulator with this Xcode${a.degraded?.hid ? ` (${a.degraded.hid})` : ''}.`
              : undefined,
        },
        frameServer: null,
        frameDir: null,
        onFrame: null,
      };
      client.exited$(() => {
        this.sessions.delete(udid);
        void this.closeFrames(session);
      });
      return session;
    } catch (e) {
      client.kill();
      throw e;
    }
  }

  async attach(id: string): Promise<AttachInfo> {
    const s = await this.session(id);
    const { pointWidth: _w, pointHeight: _h, ...info } = s.attach;
    void _w;
    void _h;
    return info;
  }

  async detach(id: string): Promise<void> {
    const udid = this.udid(id);
    const s = this.sessions.get(udid);
    if (!s) return;
    this.sessions.delete(udid);
    const session = await s.catch(() => null);
    if (!session) return;
    await this.closeFrames(session);
    session.client.kill();
  }

  private async closeFrames(s: Session): Promise<void> {
    s.onFrame = null;
    const server = s.frameServer;
    s.frameServer = null;
    if (server) await new Promise<void>((r) => server.close(() => r()));
    if (s.frameDir) await rm(s.frameDir, { recursive: true, force: true }).catch(() => {});
    s.frameDir = null;
  }

  async stream(id: string, onFrame: (frame: EncodedFrame) => void): Promise<StreamHandle> {
    const s = await this.session(id);
    s.onFrame = onFrame;
    if (!s.frameServer) {
      // The socket path must stay under the 104-byte Unix socket cap, and the
      // helper's sandbox lets it reach only temp: a 0700 folder in os.tmpdir().
      s.frameDir = await mkdtemp(join(tmpdir(), 'd0dev-'));
      const socketPath = join(s.frameDir, 'f.sock');
      const server = net.createServer((sock) => {
        const reader = new FrameReader();
        sock.on('data', (chunk: Buffer) => {
          try {
            for (const f of reader.push(
              new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
            ))
              s.onFrame?.({ seq: f.seq, key: f.key, config: f.config, data: f.data });
          } catch (e) {
            this.opts.log?.(`[ios-helper] frame stream broken: ${String(e)}`);
            sock.destroy();
          }
        });
        sock.on('error', () => {});
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, () => resolve());
      });
      s.frameServer = server;
      await s.client.call('stream.start', { socketPath }, 20_000);
    }
    return {
      keyframe: () => void s.client.call('stream.keyframe', {}, 5_000).catch(() => {}),
      stop: () => {
        void s.client.call('stream.stop', {}, 10_000).catch(() => {});
        void this.closeFrames(s);
      },
    };
  }

  async touch(id: string, phase: TouchPhase, x: number, y: number): Promise<void> {
    const s = await this.session(id);
    await s.client.call('touch', { phase, x, y }, 5_000);
  }

  async swipe(id: string, from: Point, to: Point, durationMs: number): Promise<void> {
    const s = await this.session(id);
    await s.client.call(
      'swipe',
      { startX: from.x, startY: from.y, endX: to.x, endY: to.y, durationMs },
      durationMs + 10_000,
    );
  }

  async key(id: string, usage: number, down?: boolean): Promise<void> {
    const s = await this.session(id);
    await s.client.call(
      'key',
      down === undefined ? { usage } : { usage, phase: down ? 'down' : 'up' },
      5_000,
    );
  }

  async text(id: string, text: string): Promise<void> {
    if (TYPABLE.test(text)) {
      const s = await this.session(id);
      await s.client.call('text', { text }, 30_000);
      return;
    }
    // Emoji and other non-ASCII text: through the pasteboard (any layout).
    await this.setClipboard(id, text, true);
  }

  async button(id: string, name: string): Promise<void> {
    if (!IOS_BUTTONS.includes(name))
      throw new DeviceError(`No "${name}" button on iOS`, 'EUNSUPPORTED');
    const s = await this.session(id);
    await s.client.call('button', { name }, 5_000);
  }

  async setClipboard(id: string, text: string, paste: boolean): Promise<void> {
    const udid = this.udid(id);
    await new Promise<void>((resolve, reject) => {
      const p = spawn('/usr/bin/xcrun', ['simctl', 'pbcopy', udid], {
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      let err = '';
      p.stderr?.on('data', (d) => (err += String(d)));
      const timer = setTimeout(() => p.kill('SIGKILL'), 15_000);
      p.once('exit', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else
          reject(
            new DeviceError(`Could not set the simulator's clipboard: ${err.trim()}`, 'ECLIPBOARD'),
          );
      });
      p.once('error', reject);
      p.stdin?.end(text);
    });
    if (!paste) return;
    // ⌘V on the simulator's hardware keyboard.
    await this.key(id, HID.leftGui, true);
    try {
      await this.key(id, HID.v);
    } finally {
      await this.key(id, HID.leftGui, false);
    }
  }

  async getClipboard(id: string): Promise<string> {
    return this.simctl(['pbpaste', this.udid(id)], 15_000);
  }

  async tree(id: string): Promise<UiNode> {
    const s = await this.session(id);
    const res = await s.client.call<{ tree: IosNode }>('describe-ui', {}, 30_000);
    return normalizeIosTree(res.tree, s.attach.pointWidth, s.attach.pointHeight);
  }

  async screenshot(id: string): Promise<Buffer> {
    const s = await this.session(id);
    const res = await s.client.call<{ base64?: string }>('screenshot', {}, 30_000);
    if (!res.base64) throw new DeviceError('The simulator gave no screenshot', 'ESCREENSHOT');
    return Buffer.from(res.base64, 'base64');
  }

  async install(id: string, path: string): Promise<void> {
    await this.simctl(['install', this.udid(id), path], 180_000);
  }

  async launch(id: string, appId: string): Promise<void> {
    if (!isBundleId(appId)) throw new DeviceError('Not a bundle id', 'EINVAL');
    const udid = this.udid(id);
    this.consoles.get(udid)?.kill();
    // `--console-pty` hands the app's stdout / stderr (print, NSLog) to a pty
    // we own: that is the log panel's "app output". The process lives as long
    // as the app does.
    const env = this.toolchain
      ? { ...process.env, DEVELOPER_DIR: this.toolchain.developerDir }
      : process.env;
    const pty = ptySpawn(
      '/usr/bin/xcrun',
      ['simctl', 'launch', '--console-pty', '--terminate-running-process', udid, appId],
      { name: 'xterm-256color', cols: 200, rows: 50, env: env as Record<string, string> },
    );
    let started = false;
    let buf = '';
    const launched = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => (started ? resolve() : reject(new DeviceError('The app did not launch', 'ELAUNCH'))),
        30_000,
      );
      pty.onData((d) => {
        buf += d.replace(/\r/g, '');
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          // simctl's own first line: "<bundle id>: <pid>".
          if (!started && line.startsWith(`${appId}:`)) {
            started = true;
            clearTimeout(timer);
            resolve();
            continue;
          }
          if (!line.trim()) continue;
          const entry: LogEntry = {
            ts: Date.now(),
            level: 'info',
            source: 'app-output',
            text: line,
          };
          for (const f of this.appOutput.get(`${udid}\0${appId}`) ?? []) f(entry);
        }
      });
      pty.onExit(({ exitCode }) => {
        clearTimeout(timer);
        if (this.consoles.get(udid)?.kill === kill) this.consoles.delete(udid);
        if (!started)
          reject(
            new DeviceError(
              `The app did not launch (exit ${exitCode}): ${buf.trim().split('\n').pop() ?? ''}`,
              'ELAUNCH',
            ),
          );
      });
    });
    const kill = (): void => {
      try {
        pty.kill();
      } catch {
        // gone
      }
    };
    this.consoles.set(udid, { kill });
    await launched;
  }

  async configure(id: string, setting: DeviceSetting): Promise<void> {
    for (const args of iosConfigureArgs(this.udid(id), setting)) await this.simctl(args, 30_000);
  }

  async openUrl(id: string, url: string): Promise<void> {
    await this.simctl(['openurl', this.udid(id), url], 30_000);
  }

  private async appsJson(udid: string): Promise<string> {
    const plist = await this.simctl(['listapps', udid], 30_000);
    return new Promise((resolve, reject) => {
      const p = spawn('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], {
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      let out = '';
      p.stdout?.on('data', (d) => (out += String(d)));
      p.once('exit', (code) =>
        code === 0 ? resolve(out) : reject(new DeviceError('Could not read the app list', 'EAPPS')),
      );
      p.once('error', reject);
      p.stdin?.end(plist);
    });
  }

  async apps(id: string): Promise<InstalledApp[]> {
    // The user's own apps first, then the system's (Safari, Settings…).
    const json = await this.appsJson(this.udid(id));
    const mine = parseListApps(json);
    const ids = new Set(mine.map((a) => a.id));
    return [
      ...mine,
      ...parseListApps(json, true)
        .filter((a) => !ids.has(a.id))
        .map((a) => ({ ...a, system: true })),
    ];
  }

  async addMedia(id: string, paths: string[]): Promise<void> {
    await this.simctl(['addmedia', this.udid(id), ...paths], 120_000);
  }

  async logs(
    id: string,
    appId: string,
    onEntry: (entry: LogEntry) => void,
  ): Promise<{ stop(): void }> {
    if (!isBundleId(appId)) throw new DeviceError('Not a bundle id', 'EINVAL');
    const udid = this.udid(id);
    const exe = executableOf(await this.appsJson(udid), appId) ?? appId.split('.').pop() ?? appId;
    // App stdout from our own launch.
    const key = `${udid}\0${appId}`;
    let sinks = this.appOutput.get(key);
    if (!sinks) this.appOutput.set(key, (sinks = new Set()));
    sinks.add(onEntry);
    // The unified log, filtered to the app.
    const child: ChildProcess = spawn(
      '/usr/bin/xcrun',
      [
        'simctl',
        'spawn',
        udid,
        'log',
        'stream',
        '--style',
        'ndjson',
        '--level',
        // Debug lines are mostly the system's own chatter; info and up is the app's.
        'info',
        '--predicate',
        appLogPredicate(exe, appId),
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let buf = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const e = parseLogStreamLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (e) onEntry(e);
      }
      if (buf.length > 1 << 20) buf = '';
    });
    // Crash reports for the app (the simulator writes them on this Mac).
    const reports = join(homedir(), 'Library', 'Logs', 'DiagnosticReports');
    let watcher: FSWatcher | null = null;
    const seen = new Set<string>();
    if (existsSync(reports)) {
      try {
        watcher = watch(reports, (_ev, name) => {
          if (!name || !name.endsWith('.ips') || seen.has(name)) return;
          if (!name.startsWith(exe)) return;
          seen.add(name);
          // The file is written in one go but may land a moment after the event.
          setTimeout(() => {
            void readFile(join(reports, name), 'utf8')
              .then((text) => {
                const r = parseIps(text);
                if (r && (r.bundleId === appId || r.app === exe)) onEntry(crashEntry(r));
              })
              .catch(() => {});
          }, 500);
        });
      } catch {
        watcher = null;
      }
    }
    return {
      stop: () => {
        sinks?.delete(onEntry);
        child.kill('SIGTERM');
        watcher?.close();
      },
    };
  }

  async dispose(): Promise<void> {
    for (const c of this.consoles.values()) c.kill();
    this.consoles.clear();
    const all = [...this.sessions.keys()];
    await Promise.all(all.map((u) => this.detach(`ios:${u}`)));
  }
}
