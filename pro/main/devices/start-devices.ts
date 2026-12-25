import { app, type BrowserWindow } from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FeatureRegistrar } from '@main/pro-ipc';
import type { DeviceBackend } from './device-backend';
import { DeviceManager } from './device-manager';
import { registerDevicesIpc } from './devices-ipc';
import { IosBackend } from './ios/ios-backend';
import { AndroidBackend } from './android/android-backend';
import { findOnPath } from '@main/user-path';

/**
 * The device tab in main: the
 * backends, the manager and the `devices:*` IPC. Started from Pro's
 * `register`; the `d0 device` namespace reaches the manager through
 * `deviceManager()`.
 */

let current: DeviceManager | null = null;

/** The running manager, for `d0 device` (null before register / after dispose). */
export function deviceManager(): DeviceManager | null {
  return current;
}

/**
 * Where the shipped files of the device tab are: `out/main/device` (unpacked
 * from the archive in a package - swiftc and `adb push` need real files), or
 * the sources in a tree that has not been built yet.
 */
export function deviceResourcesDir(): { iosHelper: string; scrcpy: string } {
  const root = app.getAppPath().replace(/app\.asar$/, 'app.asar.unpacked');
  const built = join(root, 'out', 'main', 'device');
  if (existsSync(join(built, 'ios-helper')))
    return { iosHelper: join(built, 'ios-helper'), scrcpy: join(built, 'scrcpy') };
  return {
    iosHelper: join(app.getAppPath(), 'pro', 'native', 'ios-helper'),
    scrcpy: join(app.getAppPath(), 'pro', 'resources', 'device', 'scrcpy'),
  };
}

/** The bundled scrcpy server and its pinned hash (`pins.json` beside it). */
function scrcpyJar(dir: string): { jarPath: string; jarSha256: string } {
  try {
    const pins = JSON.parse(readFileSync(join(dir, 'pins.json'), 'utf8')) as {
      file: string;
      sha256: string;
    };
    return { jarPath: join(dir, pins.file), jarSha256: pins.sha256 };
  } catch {
    // No pins: no jar either - the backend says so when a device is opened.
    return { jarPath: join(dir, 'missing.jar'), jarSha256: '' };
  }
}

export function startDevices(ctx: {
  ipc: FeatureRegistrar;
  userData: string;
  windows: () => Iterable<BrowserWindow>;
}): () => void {
  const backends: Partial<Record<'ios' | 'android', DeviceBackend>> = {};
  const live = (): BrowserWindow[] => [...ctx.windows()].filter((w) => !w.isDestroyed());
  if (process.platform === 'darwin') {
    backends.ios = new IosBackend({
      helperSourceDir: deviceResourcesDir().iosHelper,
      cacheRoot: join(ctx.userData, 'device-helper'),
      log: (line) => console.log(line),
      onPreparing: (line) => {
        for (const w of live()) w.webContents.send('devices:preparing', { platform: 'ios', line });
      },
    });
  }
  // Android everywhere adb runs: emulators and phones.
  backends.android = new AndroidBackend({
    ...scrcpyJar(deviceResourcesDir().scrcpy),
    findAdbOnPath: () => findOnPath(process.platform === 'win32' ? 'adb.exe' : 'adb'),
    log: (line) => console.log(line),
  });
  const manager = new DeviceManager(backends, {
    changed: () => {
      for (const w of live()) w.webContents.send('devices:changed', {});
    },
  });
  current = manager;
  const disposeIpc = registerDevicesIpc(ctx.ipc, { manager, log: (l) => console.log(l) });
  return () => {
    disposeIpc();
    if (current === manager) current = null;
    void manager.dispose();
  };
}
