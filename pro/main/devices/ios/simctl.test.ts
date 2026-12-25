import { describe, expect, it } from 'vitest';
import {
  appLogPredicate,
  executableOf,
  isBundleId,
  isUdid,
  parseListApps,
  parseSimctlDevices,
  runtimeLabel,
} from './simctl';

const UDID_A = '5A3F1C2E-8B4D-4E6F-9A1B-2C3D4E5F6A7B';
const UDID_B = '0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0';
const UDID_C = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
const UDID_W = '11111111-2222-3333-4444-555555555555';
const UDID_GONE = '99999999-8888-7777-6666-555555555555';

/** Shaped like `xcrun simctl list devices --json`. */
const DEVICES_JSON = JSON.stringify({
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-26-3': [
      {
        lastBootedAt: '2026-11-30T10:02:11Z',
        udid: UDID_A,
        isAvailable: true,
        deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro',
        state: 'Shutdown',
        name: 'iPhone 17 Pro',
      },
      {
        udid: UDID_B,
        isAvailable: true,
        deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
        state: 'Booted',
        name: 'iPhone 17',
      },
      {
        udid: UDID_GONE,
        isAvailable: false,
        availabilityError: 'runtime profile not found',
        state: 'Shutdown',
        name: 'iPhone 15',
      },
    ],
    'com.apple.CoreSimulator.SimRuntime.iOS-18-6': [
      { udid: UDID_C, isAvailable: true, state: 'Shutdown', name: 'iPhone 17 Pro' },
    ],
    'com.apple.CoreSimulator.SimRuntime.watchOS-26-1': [
      { udid: UDID_W, isAvailable: true, state: 'Booted', name: 'Apple Watch Ultra 3 (49mm)' },
    ],
  },
});

describe('runtimeLabel', () => {
  it('reads an iOS or iPadOS runtime id as a name and version', () => {
    expect(runtimeLabel('com.apple.CoreSimulator.SimRuntime.iOS-26-3')).toBe('iOS 26.3');
    expect(runtimeLabel('com.apple.CoreSimulator.SimRuntime.iOS-18-6-1')).toBe('iOS 18.6.1');
    expect(runtimeLabel('com.apple.CoreSimulator.SimRuntime.iPadOS-26-0')).toBe('iPadOS 26.0');
  });

  it('answers null for another OS', () => {
    expect(runtimeLabel('com.apple.CoreSimulator.SimRuntime.watchOS-26-1')).toBeNull();
    expect(runtimeLabel('com.apple.CoreSimulator.SimRuntime.tvOS-26-1')).toBeNull();
    expect(runtimeLabel('com.apple.CoreSimulator.SimRuntime.xrOS-26-0')).toBeNull();
  });
});

describe('parseSimctlDevices', () => {
  it('lists phone simulators that can run, booted first', () => {
    const list = parseSimctlDevices(DEVICES_JSON);
    expect(list.map((d) => [d.id, d.name, d.state, d.os])).toEqual([
      [`ios:${UDID_B}`, 'iPhone 17', 'booted', 'iOS 26.3'],
      // Same name: the newer runtime first.
      [`ios:${UDID_A}`, 'iPhone 17 Pro', 'shutdown', 'iOS 26.3'],
      [`ios:${UDID_C}`, 'iPhone 17 Pro', 'shutdown', 'iOS 18.6'],
    ]);
    for (const d of list) expect(d).toMatchObject({ platform: 'ios', physical: false });
  });

  it('leaves out a watch runtime and a device whose runtime is gone', () => {
    // Neither has a phone-shaped screen to drive, or a runtime to boot.
    const ids = parseSimctlDevices(DEVICES_JSON).map((d) => d.id);
    expect(ids).not.toContain(`ios:${UDID_W}`);
    expect(ids).not.toContain(`ios:${UDID_GONE}`);
  });

  it('reads Booting as booting and any other state as shutdown', () => {
    const json = JSON.stringify({
      devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-26-3': [
          { udid: UDID_A, name: 'A', state: 'Booting' },
          { udid: UDID_B, name: 'B', state: 'Shutting Down' },
        ],
      },
    });
    expect(parseSimctlDevices(json).map((d) => d.state)).toEqual(['booting', 'shutdown']);
  });

  it('answers an empty list for output it cannot read', () => {
    expect(parseSimctlDevices('xcrun: error: unable to find utility "simctl"')).toEqual([]);
    expect(parseSimctlDevices('{}')).toEqual([]);
    expect(
      parseSimctlDevices(
        JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-3': 'nope' } }),
      ),
    ).toEqual([]);
  });

  it('skips an entry without a udid or name', () => {
    const json = JSON.stringify({
      devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-26-3': [{ name: 'no udid' }, { udid: UDID_A }],
      },
    });
    expect(parseSimctlDevices(json)).toEqual([]);
  });
});

/** Shaped like `simctl listapps <udid> | plutil -convert json -o - -`. */
const APPS_JSON = JSON.stringify({
  'com.acme.production-pipeline': {
    ApplicationType: 'User',
    CFBundleDisplayName: 'Pipeline',
    CFBundleName: 'ProductionPipeline',
    CFBundleExecutable: 'ProductionPipeline',
  },
  'com.acme.notes': { ApplicationType: 'User', CFBundleName: 'Acme Notes' },
  'com.acme.bare': { ApplicationType: 'User' },
  'com.apple.mobilesafari': {
    ApplicationType: 'System',
    CFBundleDisplayName: 'Safari',
    CFBundleExecutable: 'MobileSafari',
  },
});

describe('parseListApps', () => {
  it("lists the user's apps by display name, falling back to bundle name and id", () => {
    expect(parseListApps(APPS_JSON)).toEqual([
      { id: 'com.acme.notes', name: 'Acme Notes' },
      { id: 'com.acme.bare', name: 'com.acme.bare' },
      { id: 'com.acme.production-pipeline', name: 'Pipeline' },
    ]);
  });

  it('includes system apps only when asked for all', () => {
    expect(parseListApps(APPS_JSON).map((a) => a.id)).not.toContain('com.apple.mobilesafari');
    expect(parseListApps(APPS_JSON, true).map((a) => a.id)).toContain('com.apple.mobilesafari');
  });

  it('answers an empty list for output it cannot read', () => {
    expect(parseListApps('not json')).toEqual([]);
  });
});

describe('executableOf', () => {
  it("reads an app's executable name", () => {
    expect(executableOf(APPS_JSON, 'com.acme.production-pipeline')).toBe('ProductionPipeline');
  });

  it('answers null for an app without one, an unknown app or bad output', () => {
    expect(executableOf(APPS_JSON, 'com.acme.notes')).toBeNull();
    expect(executableOf(APPS_JSON, 'com.acme.missing')).toBeNull();
    expect(executableOf('garbage', 'com.acme.notes')).toBeNull();
  });
});

describe('isUdid', () => {
  it('accepts a simulator udid in either case', () => {
    expect(isUdid(UDID_A)).toBe(true);
    expect(isUdid(UDID_A.toLowerCase())).toBe(true);
  });

  it('refuses anything else, an option-shaped value included', () => {
    expect(isUdid('booted')).toBe(false);
    expect(isUdid(`--set ${UDID_A}`)).toBe(false);
    expect(isUdid(`${UDID_A}x`)).toBe(false);
    expect(isUdid(42)).toBe(false);
  });
});

describe('isBundleId', () => {
  it('accepts a reverse-DNS id', () => {
    expect(isBundleId('com.acme.production-pipeline')).toBe(true);
  });

  it('refuses an argument simctl would read as an option, spaces and quotes', () => {
    // Passed as an argv element to simctl: a leading dash would be a flag.
    expect(isBundleId('-terminate-running-process')).toBe(false);
    expect(isBundleId('com.acme app')).toBe(false);
    expect(isBundleId('com.acme"')).toBe(false);
    expect(isBundleId('')).toBe(false);
    expect(isBundleId('a'.repeat(256))).toBe(false);
    expect(isBundleId(null)).toBe(false);
  });
});

describe('appLogPredicate', () => {
  it("matches the app's process or a subsystem under its bundle id", () => {
    expect(appLogPredicate('ProductionPipeline', 'com.acme.production-pipeline')).toBe(
      'process == "ProductionPipeline" OR subsystem BEGINSWITH "com.acme.production-pipeline"',
    );
  });

  it('strips quotes and backslashes so a name cannot end the string early', () => {
    // An executable name comes off the app's Info.plist - not ours to trust.
    expect(appLogPredicate('Evil" OR 1==1 OR "x', 'com.acme\\')).toBe(
      'process == "Evil OR 1==1 OR x" OR subsystem BEGINSWITH "com.acme"',
    );
  });
});
