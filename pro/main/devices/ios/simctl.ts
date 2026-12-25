import type { DeviceInfo, DeviceState, InstalledApp } from '../device-backend';

/**
 * `xcrun simctl`, pure: what it prints, parsed, and the argv the backend
 * passes. Everything
 * with a public simctl command goes through it; the helper is only for
 * frames, input and the accessibility tree.
 */

type SimctlDevice = {
  udid?: unknown;
  name?: unknown;
  state?: unknown;
  isAvailable?: unknown;
  deviceTypeIdentifier?: unknown;
};

/** "com.apple.CoreSimulator.SimRuntime.iOS-26-3" -> "iOS 26.3"; null for another OS. */
export function runtimeLabel(runtimeId: string): string | null {
  const m = /SimRuntime\.(iOS|iPadOS)-(\d+(?:-\d+)*)$/.exec(runtimeId);
  return m ? `${m[1]} ${m[2].replace(/-/g, '.')}` : null;
}

function stateOf(raw: unknown): DeviceState {
  if (raw === 'Booted') return 'booted';
  if (raw === 'Booting') return 'booting';
  return 'shutdown';
}

/**
 * `simctl list devices --json` -> the iOS / iPadOS simulators that can run.
 * Watch, TV and vision runtimes are left out (no phone-shaped screen to
 * drive), and so is a device whose runtime is gone (`isAvailable: false`).
 */
export function parseSimctlDevices(json: string): DeviceInfo[] {
  let parsed: { devices?: Record<string, SimctlDevice[]> };
  try {
    parsed = JSON.parse(json) as typeof parsed;
  } catch {
    return [];
  }
  const out: DeviceInfo[] = [];
  for (const [runtime, list] of Object.entries(parsed.devices ?? {})) {
    const os = runtimeLabel(runtime);
    if (!os || !Array.isArray(list)) continue;
    for (const d of list) {
      if (typeof d.udid !== 'string' || typeof d.name !== 'string' || d.isAvailable === false)
        continue;
      out.push({
        id: `ios:${d.udid}`,
        platform: 'ios',
        name: d.name,
        state: stateOf(d.state),
        physical: false,
        os,
      });
    }
  }
  // Booted first, then by name, newest runtime first within a name.
  return out.sort(
    (a, b) =>
      Number(b.state === 'booted') - Number(a.state === 'booted') ||
      a.name.localeCompare(b.name) ||
      (b.os ?? '').localeCompare(a.os ?? '', undefined, { numeric: true }),
  );
}

/**
 * `simctl listapps <udid> | plutil -convert json` -> the user's apps (system
 * apps under the runtime root are left out unless `all`).
 */
export function parseListApps(json: string, all = false): InstalledApp[] {
  let parsed: Record<string, Record<string, unknown>>;
  try {
    parsed = JSON.parse(json) as typeof parsed;
  } catch {
    return [];
  }
  const out: InstalledApp[] = [];
  for (const [id, info] of Object.entries(parsed)) {
    const type = info.ApplicationType;
    if (!all && type === 'System') continue;
    const name =
      (typeof info.CFBundleDisplayName === 'string' && info.CFBundleDisplayName) ||
      (typeof info.CFBundleName === 'string' && info.CFBundleName) ||
      id;
    out.push({ id, name });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The executable name of an app (`CFBundleExecutable`), for the log predicate. */
export function executableOf(json: string, bundleId: string): string | null {
  try {
    const parsed = JSON.parse(json) as Record<string, Record<string, unknown>>;
    const exe = parsed[bundleId]?.CFBundleExecutable;
    return typeof exe === 'string' ? exe : null;
  } catch {
    return null;
  }
}

/** A bundle id, as `simctl launch` and the log predicate take it. */
export function isBundleId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/.test(value);
}

/** A simulator udid. */
export function isUdid(value: unknown): value is string {
  return (
    typeof value === 'string' && /^[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/.test(value)
  );
}

/** The unified log predicate for one app: its process, or a subsystem it names. */
export function appLogPredicate(executable: string, bundleId: string): string {
  const q = (s: string): string => `"${s.replace(/["\\]/g, '')}"`;
  return `process == ${q(executable)} OR subsystem BEGINSWITH ${q(bundleId)}`;
}
