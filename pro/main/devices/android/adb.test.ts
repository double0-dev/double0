import { describe, expect, it } from 'vitest';
import type { LogEntry, UiNode } from '../device-backend';
import {
  androidDevices,
  isCrashStart,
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

describe('parseAdbDevices', () => {
  it('reads `adb devices -l` and skips the header and daemon lines', () => {
    const out = [
      '* daemon not running; starting now at tcp:5037',
      '* daemon started successfully',
      'List of devices attached',
      'emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 device:emu64a transport_id:3',
      '0A1B2C3D4E5F           unauthorized usb:1-1 transport_id:4',
      'R5CT1234ABC            offline transport_id:5',
      'R5CT9999XYZ            recovery transport_id:6',
      '',
    ].join('\n');
    expect(parseAdbDevices(out)).toEqual<AdbDevice[]>([
      {
        serial: 'emulator-5554',
        state: 'device',
        model: 'sdk gphone64 arm64',
        emulator: true,
      },
      { serial: '0A1B2C3D4E5F', state: 'unauthorized', model: undefined, emulator: false },
      { serial: 'R5CT1234ABC', state: 'offline', model: undefined, emulator: false },
      { serial: 'R5CT9999XYZ', state: 'other', model: undefined, emulator: false },
    ]);
  });

  it('reads Windows line endings', () => {
    const out = 'List of devices attached\r\nemulator-5556\tdevice\r\n\r\n';
    expect(parseAdbDevices(out)).toEqual([
      { serial: 'emulator-5556', state: 'device', model: undefined, emulator: true },
    ]);
  });
});

describe('parseAvdList / parseAvdName', () => {
  it('lists AVD names and ignores INFO / WARNING lines', () => {
    const out = [
      'INFO    | Storing crashdata in: /tmp/android-emma/emu-crash.db',
      'WARNING | unexpected system image feature string',
      'Medium_Phone_API_36',
      'Pixel_9.Pro-2',
      '',
    ].join('\n');
    expect(parseAvdList(out)).toEqual(['Medium_Phone_API_36', 'Pixel_9.Pro-2']);
  });

  it('reads the AVD name off the console answer, CRLF included', () => {
    // The emulator console answers with CRLF: a kept `\r` would make a new id per boot.
    expect(parseAvdName('Small_Phone\r\nOK\r\n')).toBe('Small_Phone');
    expect(parseAvdName('Small_Phone\nOK')).toBe('Small_Phone');
    expect(parseAvdName('OK\r\n')).toBeNull();
    expect(parseAvdName('')).toBeNull();
    expect(parseAvdName('KO: unknown command')).toBeNull();
  });
});

describe('androidDevices', () => {
  const emulator: AdbDevice & { avd?: string | null; os?: string } = {
    serial: 'emulator-5554',
    state: 'device',
    emulator: true,
    avd: 'Medium_Phone_API_36',
    os: 'Android 16',
  };

  it('lists a running emulator by its AVD, not its serial', () => {
    // The serial changes per boot; the id must not, or a tab loses its device.
    const [d] = androidDevices([emulator], []);
    expect(d).toEqual({
      id: 'android:avd:Medium_Phone_API_36',
      platform: 'android',
      name: 'Medium Phone API 36',
      state: 'booted',
      physical: false,
      os: 'Android 16',
    });
  });

  it('lists an AVD not running as shut down under the same id form, once', () => {
    const list = androidDevices([emulator], ['Medium_Phone_API_36', 'Small_Phone']);
    expect(list.map((d) => [d.id, d.state])).toEqual([
      ['android:avd:Medium_Phone_API_36', 'booted'],
      ['android:avd:Small_Phone', 'shutdown'],
    ]);
  });

  it('lists a phone by serial as physical, keeping an unauthorized state', () => {
    const list = androidDevices(
      [
        { serial: 'R5CT1234ABC', state: 'device', emulator: false, model: 'Pixel 9' },
        { serial: '0A1B2C3D4E5F', state: 'unauthorized', emulator: false },
        { serial: 'R5CT0000', state: 'offline', emulator: false },
      ],
      [],
    );
    expect(list.map((d) => [d.id, d.name, d.state, d.physical])).toEqual([
      ['android:R5CT1234ABC', 'Pixel 9', 'booted', true],
      ['android:0A1B2C3D4E5F', '0A1B2C3D4E5F', 'unauthorized', true],
      ['android:R5CT0000', 'R5CT0000', 'offline', true],
    ]);
  });

  it('leaves out an emulator whose AVD name is not known yet', () => {
    // Listed by serial it would get an id that changes on the next boot.
    expect(androidDevices([{ ...emulator, avd: null }], [])).toEqual([]);
  });
});

describe('isPackage / shellQuote', () => {
  it('accepts Java package names only', () => {
    expect(isPackage('com.acme.app')).toBe(true);
    expect(isPackage('com.acme.production_pipeline')).toBe(true);
    // It is put on the device's shell line: anything else is refused.
    for (const bad of [
      'a;rm -rf /',
      'com..x',
      'acme',
      '.com.acme',
      'com.acme.',
      '1com.acme',
      'com.acme app',
      42,
      null,
    ])
      expect(isPackage(bad)).toBe(false);
    expect(isPackage(`com.${'a'.repeat(260)}`)).toBe(false);
  });

  it('single-quotes a word, a single quote inside included', () => {
    expect(shellQuote('Emma Wilson')).toBe(`'Emma Wilson'`);
    expect(shellQuote(`it's`)).toBe(`'it'\\''s'`);
    expect(shellQuote('$(reboot)')).toBe(`'$(reboot)'`);
  });
});

describe('parsePackages', () => {
  it('reads `pm list packages`, sorted, and drops anything that is not a package', () => {
    const out = 'package:com.acme.app\r\npackage:android\npackage:com.acme.alpha\nnoise\n';
    expect(parsePackages(out)).toEqual(['com.acme.alpha', 'com.acme.app']);
  });
});

describe('parseUiautomator', () => {
  const node = (attrs: string): string =>
    `<node index="0" package="com.acme.app" checkable="false" clickable="true" focusable="true" scrollable="false" long-clickable="false" password="false" ${attrs}`;
  const DUMP = [
    `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>`,
    `<hierarchy rotation="0">`,
    `${node('text="" resource-id="" class="android.widget.FrameLayout" content-desc="" checked="false" enabled="true" focused="false" selected="false" bounds="[0,0][1080,2400]"')}>`,
    `${node('text="" resource-id="com.acme.app:id/content" class="android.widget.LinearLayout" content-desc="" checked="false" enabled="true" focused="false" selected="false" bounds="[0,0][1080,1200]"')}>`,
    `${node('text="Fish &amp; Chips &quot;today&quot; caf&#233; &lt;3" resource-id="" class="android.widget.TextView" content-desc="" checked="false" enabled="true" focused="false" selected="false" bounds="[0,120][1080,240]"')} />`,
    `${node('text="Sign in" resource-id="com.acme.app:id/login_button" class="android.widget.Button" content-desc="Sign in to Acme" checked="false" enabled="false" focused="true" selected="false" bounds="[540,1200][1080,1440]"')} />`,
    `</node>`,
    `${node('text="" resource-id="com.acme.app:id/remember" class="android.widget.CheckBox" content-desc="Remember me" checked="true" enabled="true" focused="false" selected="false" bounds="[0,1440][540,1560]"')}>`,
    `</node>`,
    `</node>`,
    `</hierarchy>`,
  ].join('');

  it('builds the tree with roles, labels, ids and frames relative to the screen', () => {
    const root = parseUiautomator(DUMP) as UiNode;
    expect(root.role).toBe('Screen');
    const [frame] = root.children ?? [];
    expect(frame.role).toBe('FrameLayout');
    expect(frame.frame).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    const [content, remember] = frame.children ?? [];
    expect(content).toMatchObject({ role: 'LinearLayout', id: 'content' });
    expect(content.label).toBeUndefined();
    const [title, button] = content.children ?? [];
    expect(title.label).toBe('Fish & Chips "today" café <3');
    expect(title.children).toBeUndefined();
    expect(button).toMatchObject({
      role: 'Button',
      label: 'Sign in',
      value: 'Sign in to Acme',
      id: 'login_button',
      enabled: false,
      focused: true,
      frame: { x: 0.5, y: 0.5, width: 0.5, height: 0.1 },
    });
    // No text: the content description is the label; checked reads as selected.
    expect(remember).toMatchObject({
      role: 'CheckBox',
      label: 'Remember me',
      id: 'remember',
      selected: true,
    });
    expect(remember.value).toBeUndefined();
    expect(remember.enabled).toBeUndefined();
  });

  it('decodes &amp; last, so an escaped entity stays literal', () => {
    const root = parseUiautomator(
      `<hierarchy>${node('text="&amp;quot;" class="android.widget.TextView" bounds="[0,0][10,10]"')} /></hierarchy>`,
    );
    expect(root?.children?.[0].label).toBe('&quot;');
  });

  it('answers null for output that is not a dump', () => {
    expect(parseUiautomator('ERROR: could not get idle state.')).toBeNull();
    expect(parseUiautomator('')).toBeNull();
  });
});

describe('parseLogcatLine', () => {
  it('reads a threadtime line with each level', () => {
    const levels = { V: 'debug', D: 'debug', I: 'info', W: 'warn', E: 'error', F: 'fault' };
    for (const [l, level] of Object.entries(levels)) {
      const e = parseLogcatLine(`11-30 14:02:03.456  1234  1250 ${l} AcmeApp: hello`, 2026);
      expect(e).toMatchObject({
        level,
        tag: 'AcmeApp',
        text: 'hello',
        pid: 1234,
        source: 'system',
      });
      expect(e?.ts).toBe(new Date(2026, 10, 30, 14, 2, 3, 456).getTime());
    }
  });

  it('keeps colons in the message and trims padding before the tag colon', () => {
    const e = parseLogcatLine(
      '11-30 14:02:03.456  1234  1250 E AndroidRuntime  : Process: com.acme.app, PID: 1234\r',
    );
    expect(e?.tag).toBe('AndroidRuntime');
    expect(e?.text).toBe('Process: com.acme.app, PID: 1234');
    const spaced = parseLogcatLine('11-30 14:02:03.456  1234  1250 I Acme Sync Worker : done: 3');
    expect(spaced?.tag).toBe('Acme Sync Worker');
    expect(spaced?.text).toBe('done: 3');
  });

  it('answers null for a buffer separator or junk', () => {
    expect(parseLogcatLine('--------- beginning of main')).toBeNull();
    expect(parseLogcatLine('--------- beginning of crash')).toBeNull();
    expect(parseLogcatLine('')).toBeNull();
  });
});

describe('isCrashStart', () => {
  const entry = (tag: string, text: string): LogEntry => ({
    ts: 0,
    level: 'error',
    source: 'system',
    tag,
    text,
  });

  it('opens a crash on a fatal exception, its process line or an ANR of the package', () => {
    expect(isCrashStart(entry('AndroidRuntime', 'FATAL EXCEPTION: main'), 'com.acme.app')).toBe(
      true,
    );
    expect(
      isCrashStart(entry('AndroidRuntime', 'Process: com.acme.app, PID: 4321'), 'com.acme.app'),
    ).toBe(true);
    expect(
      isCrashStart(
        entry('ActivityManager', 'ANR in com.acme.app (com.acme.app/.MainActivity)'),
        'com.acme.app',
      ),
    ).toBe(true);
  });

  it('ignores other tags and other packages', () => {
    expect(isCrashStart(entry('AcmeApp', 'FATAL EXCEPTION: main'), 'com.acme.app')).toBe(false);
    expect(isCrashStart(entry('ActivityManager', 'ANR in com.other.app'), 'com.acme.app')).toBe(
      false,
    );
    expect(isCrashStart(entry('AndroidRuntime', 'at com.acme.app.Main.run'), 'com.acme.app')).toBe(
      false,
    );
  });

  // Product bug: the package is matched as a prefix, so an ANR of
  // `com.acme.app.debug` is reported as a crash of the followed `com.acme.app`.
  it('does not read an ANR of a package that only starts with the followed one', () => {
    expect(
      isCrashStart(entry('ActivityManager', 'ANR in com.acme.app.debug'), 'com.acme.app'),
    ).toBe(false);
  });

  // Product bug: same prefix match on the process line.
  it('does not read the process line of a package that only starts with the followed one', () => {
    expect(
      isCrashStart(entry('AndroidRuntime', 'Process: com.acme.app.debug, PID: 99'), 'com.acme.app'),
    ).toBe(false);
  });
});
