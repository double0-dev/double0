import { dirname, join } from 'node:path';

/**
 * Where the user's Android SDK is,
 * pure over an fs seam: `ANDROID_HOME`, then
 * `ANDROID_SDK_ROOT`, then the `adb` on the user's login PATH (an app started
 * from the Dock has launchd's bare PATH, so main asks the login shell), then
 * the default folder of each OS. adb is required; the emulator is optional
 * (phones work without it).
 */

export type AndroidSdk = { adb: string; emulator: string | null; root: string | null };

export type SdkProbe = {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  home: string;
  exists: (path: string) => boolean;
  /** `adb` on the user's login PATH, or null. */
  adbOnPath: () => Promise<string | null>;
};

function tools(root: string, platform: NodeJS.Platform): { adb: string; emulator: string } {
  const exe = platform === 'win32' ? '.exe' : '';
  return {
    adb: join(root, 'platform-tools', `adb${exe}`),
    emulator: join(root, 'emulator', `emulator${exe}`),
  };
}

export function defaultSdkRoots(
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv,
): string[] {
  if (platform === 'darwin') return [join(home, 'Library', 'Android', 'sdk')];
  if (platform === 'win32')
    return env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Android', 'Sdk')] : [];
  return [join(home, 'Android', 'Sdk'), join(home, 'Android', 'sdk')];
}

export async function findAndroidSdk(p: SdkProbe): Promise<AndroidSdk | null> {
  const fromRoot = (root: string | undefined): AndroidSdk | null => {
    if (!root) return null;
    const t = tools(root, p.platform);
    if (!p.exists(t.adb)) return null;
    return { adb: t.adb, emulator: p.exists(t.emulator) ? t.emulator : null, root };
  };
  const byEnv = fromRoot(p.env.ANDROID_HOME) ?? fromRoot(p.env.ANDROID_SDK_ROOT);
  if (byEnv) return byEnv;
  const onPath = await p.adbOnPath();
  if (onPath) {
    // `<sdk>/platform-tools/adb`: the emulator sits beside it. A distro's
    // standalone adb has no SDK around it - phones only then.
    const root = dirname(dirname(onPath));
    const t = tools(root, p.platform);
    return {
      adb: onPath,
      emulator: p.exists(t.emulator) ? t.emulator : null,
      root: p.exists(t.emulator) ? root : null,
    };
  }
  for (const root of defaultSdkRoots(p.platform, p.home, p.env)) {
    const found = fromRoot(root);
    if (found) return found;
  }
  return null;
}

/** What the tab says when no SDK is found, naming where it looked. */
export function noSdkReason(
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv,
): string {
  const where = [
    'ANDROID_HOME',
    'adb on your PATH',
    ...defaultSdkRoots(platform, home, env).map((r) => r.replace(home, '~')),
  ].join(', ');
  return `Install Android Studio (or the SDK platform tools) to use Android devices. Looked in: ${where}.`;
}
