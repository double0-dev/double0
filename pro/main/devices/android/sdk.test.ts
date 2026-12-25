import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findAndroidSdk, noSdkReason, type SdkProbe } from './sdk';

const HOME = '/Users/emmaw';

function probe(o: Partial<SdkProbe> & { files?: string[]; onPath?: string | null }): SdkProbe {
  const files = new Set(o.files ?? []);
  return {
    env: o.env ?? {},
    platform: o.platform ?? 'darwin',
    home: o.home ?? HOME,
    exists: (p) => files.has(p),
    adbOnPath: async () => o.onPath ?? null,
  };
}

const adbIn = (root: string, exe = ''): string => join(root, 'platform-tools', `adb${exe}`);
const emulatorIn = (root: string, exe = ''): string => join(root, 'emulator', `emulator${exe}`);

describe('findAndroidSdk', () => {
  const envRoot = '/opt/acme/android-home';
  const sdkRoot = '/opt/acme/android-sdk-root';
  const defaultRoot = join(HOME, 'Library', 'Android', 'sdk');

  it('takes ANDROID_HOME first', async () => {
    const found = await findAndroidSdk(
      probe({
        env: { ANDROID_HOME: envRoot, ANDROID_SDK_ROOT: sdkRoot },
        files: [adbIn(envRoot), emulatorIn(envRoot), adbIn(sdkRoot), adbIn(defaultRoot)],
        onPath: '/usr/local/bin/adb',
      }),
    );
    expect(found).toEqual({ adb: adbIn(envRoot), emulator: emulatorIn(envRoot), root: envRoot });
  });

  it('falls to ANDROID_SDK_ROOT when ANDROID_HOME has no adb', async () => {
    const found = await findAndroidSdk(
      probe({
        env: { ANDROID_HOME: envRoot, ANDROID_SDK_ROOT: sdkRoot },
        files: [adbIn(sdkRoot)],
      }),
    );
    // No emulator there: phones still work.
    expect(found).toEqual({ adb: adbIn(sdkRoot), emulator: null, root: sdkRoot });
  });

  it('takes the adb on the login PATH next, with the emulator beside it', async () => {
    const root = '/opt/homebrew/share/android-commandlinetools';
    const found = await findAndroidSdk(
      probe({ onPath: adbIn(root), files: [emulatorIn(root), adbIn(defaultRoot)] }),
    );
    expect(found).toEqual({ adb: adbIn(root), emulator: emulatorIn(root), root });
  });

  it('takes a standalone adb on PATH with no emulator and no SDK root', async () => {
    // A distro's adb in /usr/bin has no SDK around it.
    const found = await findAndroidSdk(probe({ platform: 'linux', onPath: '/usr/bin/adb' }));
    expect(found).toEqual({ adb: '/usr/bin/adb', emulator: null, root: null });
  });

  it("falls to each OS's default folder", async () => {
    expect(
      await findAndroidSdk(probe({ files: [adbIn(defaultRoot), emulatorIn(defaultRoot)] })),
    ).toEqual({ adb: adbIn(defaultRoot), emulator: emulatorIn(defaultRoot), root: defaultRoot });

    const linuxRoot = join(HOME, 'Android', 'Sdk');
    expect(await findAndroidSdk(probe({ platform: 'linux', files: [adbIn(linuxRoot)] }))).toEqual({
      adb: adbIn(linuxRoot),
      emulator: null,
      root: linuxRoot,
    });

    const local = 'C:\\Users\\emmaw\\AppData\\Local';
    const winRoot = join(local, 'Android', 'Sdk');
    expect(
      await findAndroidSdk(
        probe({
          platform: 'win32',
          home: 'C:\\Users\\emmaw',
          env: { LOCALAPPDATA: local },
          files: [adbIn(winRoot, '.exe'), emulatorIn(winRoot, '.exe')],
        }),
      ),
    ).toEqual({
      adb: adbIn(winRoot, '.exe'),
      emulator: emulatorIn(winRoot, '.exe'),
      root: winRoot,
    });
  });

  it('answers null when nothing is found', async () => {
    expect(await findAndroidSdk(probe({}))).toBeNull();
    expect(await findAndroidSdk(probe({ platform: 'win32', env: {} }))).toBeNull();
  });
});

describe('noSdkReason', () => {
  it('names where it looked, with the home folder as ~', () => {
    const reason = noSdkReason('darwin', HOME, {});
    expect(reason).toContain('ANDROID_HOME');
    expect(reason).toContain('adb on your PATH');
    expect(reason).toContain(join('~', 'Library', 'Android', 'sdk'));
    expect(reason).not.toContain(HOME);
  });
});
