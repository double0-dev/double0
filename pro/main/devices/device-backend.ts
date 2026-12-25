import type { DeviceSetting } from './configure';

/**
 * The device tab's backends:
 * one interface, an iOS simulator backend and an Android one.
 * The manager, the IPC, the log ring and `d0 device` talk to this and never
 * to a platform directly.
 *
 * Ids are platform-prefixed (`ios:<udid>`, `android:<serial>`) so one list
 * holds both and every call routes by its prefix.
 */

export type DevicePlatform = 'ios' | 'android';

export type DeviceState = 'shutdown' | 'booting' | 'booted' | 'unauthorized' | 'offline';

export type DeviceInfo = {
  /** `ios:<udid>` / `android:<serial>`. */
  id: string;
  platform: DevicePlatform;
  name: string;
  state: DeviceState;
  /** A real phone (USB / network), not a simulator or emulator. */
  physical: boolean;
  /** "iOS 26.3", "Android 16". */
  os?: string;
};

/** What a device can do once attached; the toolbar and `d0` read it. */
export type DeviceCapabilities = {
  input: boolean;
  tree: boolean;
  rotate: boolean;
  clipboard: boolean;
  buttons: string[];
  logs: boolean;
  /** Two fingers at once (⌥-drag in the tab). */
  pinch?: boolean;
};

export type AttachInfo = {
  /** Display size in pixels and points (for the frame's aspect). */
  pixelWidth: number;
  pixelHeight: number;
  capabilities: DeviceCapabilities;
  /** Why input is unavailable, when it is. */
  inputNote?: string;
};

/** One encoded video frame. `config` = SPS / PPS (Annex B), sent before a keyframe. */
export type EncodedFrame = {
  seq: number;
  key: boolean;
  config: boolean;
  data: Uint8Array;
};

export type StreamHandle = { keyframe(): void; stop(): void };

export type TouchPhase = 'down' | 'move' | 'up';

/** A node of the screen's accessibility tree, normalized across platforms. */
export type UiNode = {
  role: string;
  label?: string;
  value?: string;
  /** iOS accessibilityIdentifier / Android resource-id. */
  id?: string;
  /** 0..1 from the top-left of the screen. */
  frame?: { x: number; y: number; width: number; height: number };
  /** Where a tap lands, 0..1; absent = the frame's centre. */
  point?: { x: number; y: number };
  enabled?: boolean;
  focused?: boolean;
  selected?: boolean;
  children?: UiNode[];
};

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fault';

export type LogEntry = {
  ts: number;
  level: LogLevel;
  source: 'app-output' | 'system' | 'crash';
  tag?: string;
  text: string;
};

export type InstalledApp = { id: string; name: string; system?: boolean };

export type DeviceBackend = {
  readonly platform: DevicePlatform;
  /** Whether this computer can run the backend at all, and why not. */
  available(): Promise<{ ok: true } | { ok: false; reason: string }>;
  list(): Promise<DeviceInfo[]>;
  boot(id: string): Promise<void>;
  /** Power a simulator or emulator off (a phone is never shut down from here). */
  shutdown?(id: string): Promise<void>;
  /** Make the device drivable (starts helpers); idempotent. */
  attach(id: string): Promise<AttachInfo>;
  /** Release what attach started. */
  detach(id: string): Promise<void>;
  stream(id: string, onFrame: (frame: EncodedFrame) => void): Promise<StreamHandle>;
  touch(id: string, phase: TouchPhase, x: number, y: number): Promise<void>;
  swipe(id: string, from: Point, to: Point, durationMs: number): Promise<void>;
  /** Apply a test setting: appearance, text size, location, a clean status bar. */
  configure?(id: string, setting: DeviceSetting): Promise<void>;
  /** Two fingers, mirrored around the screen's centre (`capabilities.pinch`). */
  pinch?(id: string, phase: TouchPhase, a: Point, b: Point): Promise<void>;
  /** A USB HID usage, pressed or released (omit `down` for a tap). */
  key(id: string, usage: number, down?: boolean): Promise<void>;
  text(id: string, text: string): Promise<void>;
  button(id: string, name: string): Promise<void>;
  /** Put text on the device's clipboard; `paste` also pastes it into the focused field. */
  setClipboard(id: string, text: string, paste: boolean): Promise<void>;
  getClipboard(id: string): Promise<string>;
  tree(id: string): Promise<UiNode>;
  screenshot(id: string): Promise<Buffer>;
  install(id: string, path: string): Promise<void>;
  launch(id: string, appId: string): Promise<void>;
  openUrl(id: string, url: string): Promise<void>;
  apps(id: string): Promise<InstalledApp[]>;
  addMedia(id: string, paths: string[]): Promise<void>;
  logs(id: string, appId: string, onEntry: (entry: LogEntry) => void): Promise<{ stop(): void }>;
  /**
   * The device as a command line names it (`xcrun simctl … <udid>`,
   * `adb -s <serial>`), when it differs from the id's own part: an emulator's
   * id names its AVD, its serial changes with every boot.
   */
  runTarget?(id: string): Promise<string>;
  dispose(): Promise<void>;
};

export type Point = { x: number; y: number };

export class DeviceError extends Error {
  constructor(
    message: string,
    readonly code: string = 'EDEVICE',
  ) {
    super(message);
  }
}

/** The platform of a prefixed id, or null. */
export function platformOf(id: string): DevicePlatform | null {
  if (id.startsWith('ios:')) return 'ios';
  if (id.startsWith('android:')) return 'android';
  return null;
}

/** The platform's own id (udid / serial) of a prefixed id. */
export function nativeId(id: string): string {
  const at = id.indexOf(':');
  return at < 0 ? id : id.slice(at + 1);
}

/** A coordinate pair in range, or a DeviceError: pixels sent by mistake are refused, never clamped. */
export function checkPoint(x: unknown, y: unknown): Point {
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y))
    throw new DeviceError('Coordinates must be numbers', 'EINVAL');
  if (x < 0 || x > 1 || y < 0 || y > 1)
    throw new DeviceError('Coordinates are 0..1 from the top-left, not pixels', 'EINVAL');
  return { x, y };
}
