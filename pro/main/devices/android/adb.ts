import type { DeviceInfo, DeviceState, LogEntry, LogLevel, UiNode } from '../device-backend';

/**
 * adb and its outputs, pure:
 * the device list, a package name check, quoting for the device's
 * shell, `uiautomator dump`'s XML and logcat's threadtime lines.
 *
 * Ids: an emulator is `android:avd:<name>` - stable across boots, while its
 * serial (`emulator-5554`) changes - and a phone `android:<serial>`.
 */

export type AdbDevice = {
  serial: string;
  state: 'device' | 'offline' | 'unauthorized' | 'other';
  model?: string;
  emulator: boolean;
};

/** `adb devices -l`. */
export function parseAdbDevices(out: string): AdbDevice[] {
  const devices: AdbDevice[] = [];
  for (const line of out.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('List of devices') || t.startsWith('*')) continue;
    const [serial, state, ...rest] = t.split(/\s+/);
    if (!serial || !state) continue;
    const model = rest.find((r) => r.startsWith('model:'))?.slice('model:'.length);
    devices.push({
      serial,
      state:
        state === 'device' || state === 'offline' || state === 'unauthorized' ? state : 'other',
      model: model?.replace(/_/g, ' '),
      emulator: serial.startsWith('emulator-'),
    });
  }
  return devices;
}

/** `emulator -list-avds`: one name per line (warnings start with INFO / WARNING). */
export function parseAvdList(out: string): string[] {
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^[A-Za-z0-9._-]+$/.test(l));
}

/** `adb -s emulator-5554 emu avd name` -> the AVD's name (first line; then "OK"). */
export function parseAvdName(out: string): string | null {
  const first = out.split('\n')[0]?.trim();
  return first && first !== 'OK' && /^[A-Za-z0-9._-]+$/.test(first) ? first : null;
}

/** The device list: running emulators by their AVD, AVDs not started, then phones. */
export function androidDevices(
  running: readonly (AdbDevice & { avd?: string | null; os?: string })[],
  avds: readonly string[],
): DeviceInfo[] {
  const out: DeviceInfo[] = [];
  const stateOf = (d: AdbDevice): DeviceState =>
    d.state === 'device' ? 'booted' : d.state === 'unauthorized' ? 'unauthorized' : 'offline';
  const seenAvd = new Set<string>();
  for (const d of running) {
    if (d.emulator && d.avd) {
      seenAvd.add(d.avd);
      out.push({
        id: `android:avd:${d.avd}`,
        platform: 'android',
        name: d.avd.replace(/_/g, ' '),
        state: stateOf(d),
        physical: false,
        os: d.os,
      });
    } else if (!d.emulator) {
      out.push({
        id: `android:${d.serial}`,
        platform: 'android',
        name: d.model ?? d.serial,
        state: stateOf(d),
        physical: true,
        os: d.os,
      });
    }
  }
  for (const avd of avds) {
    if (seenAvd.has(avd)) continue;
    out.push({
      id: `android:avd:${avd}`,
      platform: 'android',
      name: avd.replace(/_/g, ' '),
      state: 'shutdown',
      physical: false,
    });
  }
  return out;
}

/** A Java package name (`com.acme.app`). Strict: it is put on the device's shell line. */
export function isPackage(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(value) &&
    value.length < 256
  );
}

/** A word for the device's `sh`: single-quoted (adb joins shell arguments with spaces). */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** `pm list packages` -> package names. */
export function parsePackages(out: string): string[] {
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('package:'))
    .map((l) => l.slice('package:'.length))
    .filter(isPackage)
    .sort();
}

// ---- uiautomator -------------------------------------------------------------

const ATTR = /([\w-]+)="([^"]*)"/g;

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

const BOUNDS = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/;

/**
 * `uiautomator dump`'s XML -> the normalized tree: the class's short name as
 * the role, text (else content-desc) as the label, resource-id without its
 * package prefix as the id, bounds 0..1 of the screen (the first node's
 * bounds - the root covers the display). Null on XML that is not a dump.
 */
export function parseUiautomator(xml: string): UiNode | null {
  const start = xml.indexOf('<hierarchy');
  if (start < 0) return null;
  const root: UiNode = { role: 'Screen', children: [] };
  const stack: UiNode[] = [root];
  let screen: { w: number; h: number } | null = null;
  const tags = /<(\/?)node\b([^>]*?)(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = tags.exec(xml.slice(start)))) {
    const [, closing, attrText, selfClosing] = m;
    if (closing) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const a: Record<string, string> = {};
    for (const [, k, v] of attrText.matchAll(ATTR)) a[k] = unescapeXml(v);
    const b = BOUNDS.exec(a.bounds ?? '');
    let frame: UiNode['frame'];
    if (b) {
      const [x1, y1, x2, y2] = b.slice(1).map(Number);
      if (!screen && x2 > 0 && y2 > 0) screen = { w: x2, h: y2 };
      if (screen)
        frame = {
          x: round(x1 / screen.w),
          y: round(y1 / screen.h),
          width: round((x2 - x1) / screen.w),
          height: round((y2 - y1) / screen.h),
        };
    }
    const cls = a.class ?? '';
    const node: UiNode = { role: cls.split('.').pop() || 'View' };
    const label = a.text || a['content-desc'];
    if (label) node.label = label;
    if (a.text && a['content-desc'] && a['content-desc'] !== a.text) node.value = a['content-desc'];
    const rid = a['resource-id'];
    if (rid) node.id = rid.includes(':id/') ? rid.slice(rid.indexOf(':id/') + 4) : rid;
    if (frame) node.frame = frame;
    if (a.enabled === 'false') node.enabled = false;
    if (a.focused === 'true') node.focused = true;
    if (a.selected === 'true' || a.checked === 'true') node.selected = true;
    if (a.password === 'true') node.value = undefined;
    const parent = stack[stack.length - 1];
    (parent.children ??= []).push(node);
    if (!selfClosing) stack.push(node);
  }
  return root;
}

const round = (n: number): number => Math.round(n * 10_000) / 10_000;

// ---- logcat ------------------------------------------------------------------

const LOGCAT_LEVEL: Record<string, LogLevel> = {
  V: 'debug',
  D: 'debug',
  I: 'info',
  W: 'warn',
  E: 'error',
  F: 'fault',
  A: 'fault',
};

/**
 * One `logcat -v threadtime` line: `MM-DD HH:MM:SS.mmm  PID  TID L TAG: msg`.
 * `year` fills the year logcat leaves out. Null for a separator or junk.
 */
export function parseLogcatLine(
  line: string,
  year = new Date().getFullYear(),
): (LogEntry & { pid: number }) | null {
  const m =
    /^(\d\d)-(\d\d)\s+(\d\d):(\d\d):(\d\d)\.(\d{3})\s+(\d+)\s+\d+\s+([VDIWEFA])\s+(.*?)\s*:\s?(.*)$/.exec(
      line.replace(/\r$/, ''),
    );
  if (!m) return null;
  const [, mo, d, h, mi, s, ms, pid, lvl, tag, text] = m;
  const ts = new Date(
    year,
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(s),
    Number(ms),
  ).getTime();
  return {
    ts,
    level: LOGCAT_LEVEL[lvl] ?? 'info',
    source: 'system',
    tag: tag.trim() || undefined,
    text,
    pid: Number(pid),
  };
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether a crash-buffer line names `pkg` as the crashed process - exactly,
 * never a package that only starts with its name (`com.acme.app.debug` is
 * not `com.acme.app`): `Process: <pkg>, PID: …` or `ANR in <pkg> (…)`.
 */
export function crashOwnedBy(text: string, pkg: string): boolean {
  return new RegExp(`(?:^|\\s)(?:Process: |ANR in )${escapeRe(pkg)}(?=[,\\s(]|$)`).test(text);
}

/**
 * Lines that belong to a crash of `pkg`: the line that opens any Java crash
 * (`FATAL EXCEPTION` - which process is named on a later line, so the
 * caller holds the block until `crashOwnedBy` says), and the process or ANR
 * line naming `pkg` exactly.
 */
export function isCrashStart(entry: LogEntry, pkg: string): boolean {
  if (entry.tag === 'AndroidRuntime' && /^FATAL EXCEPTION/.test(entry.text)) return true;
  if (entry.tag !== 'AndroidRuntime' && entry.tag !== 'ActivityManager') return false;
  return crashOwnedBy(entry.text, pkg);
}
