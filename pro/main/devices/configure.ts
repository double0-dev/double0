/**
 * Device settings an app is tested under,
 * pure: one vocabulary for both platforms - appearance,
 * text size, location, a clean status bar - and the command lines each
 * platform runs for it. Values are checked here; nothing an agent types
 * reaches a shell unchecked.
 */

export type DeviceSetting =
  | { kind: 'appearance'; value: 'light' | 'dark' }
  | { kind: 'text-size'; value: TextSize }
  | { kind: 'location'; lat: number; lon: number }
  | { kind: 'status-bar'; value: 'clean' | 'reset' };

export const TEXT_SIZES = ['small', 'default', 'large', 'larger', 'largest'] as const;
export type TextSize = (typeof TEXT_SIZES)[number];

export const CONFIGURE_KINDS = ['appearance', 'text-size', 'location', 'status-bar'] as const;

/** `appearance dark`, `text-size larger`, `location 46.05,14.51`, `status-bar clean` -> a setting, or why not. */
export function parseSetting(kind: unknown, raw: unknown): DeviceSetting | { error: string } {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  switch (kind) {
    case 'appearance':
      return v === 'light' || v === 'dark'
        ? { kind, value: v }
        : { error: 'appearance is light or dark' };
    case 'text-size':
      return (TEXT_SIZES as readonly string[]).includes(v)
        ? { kind, value: v as TextSize }
        : { error: `text-size is ${TEXT_SIZES.join(', ')}` };
    case 'location': {
      const m = /^(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/.exec(v);
      const lat = m ? Number(m[1]) : NaN;
      const lon = m ? Number(m[2]) : NaN;
      if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180))
        return { error: 'location is latitude,longitude (46.05,14.51)' };
      return { kind, lat, lon };
    }
    case 'status-bar':
      return v === 'clean' || v === 'reset'
        ? { kind, value: v }
        : { error: 'status-bar is clean or reset' };
    default:
      return { error: `the settings are ${CONFIGURE_KINDS.join(', ')}` };
  }
}

/** The setting in words, for the answer and the activity log. */
export function describeSetting(s: DeviceSetting): string {
  if (s.kind === 'location') return `location ${s.lat},${s.lon}`;
  return `${s.kind} ${s.value}`;
}

const IOS_TEXT: Record<TextSize, string> = {
  small: 'small',
  default: 'large',
  large: 'extra-large',
  larger: 'extra-extra-large',
  largest: 'accessibility-large',
};

/** `xcrun simctl …` argv lists for an iOS simulator. */
export function iosConfigureArgs(udid: string, s: DeviceSetting): string[][] {
  switch (s.kind) {
    case 'appearance':
      return [['ui', udid, 'appearance', s.value]];
    case 'text-size':
      return [['ui', udid, 'content_size', IOS_TEXT[s.value]]];
    case 'location':
      return [['location', udid, 'set', `${s.lat},${s.lon}`]];
    case 'status-bar':
      return s.value === 'reset'
        ? [['status_bar', udid, 'clear']]
        : [
            [
              'status_bar',
              udid,
              'override',
              '--time',
              '9:41',
              '--dataNetwork',
              'wifi',
              '--wifiMode',
              'active',
              '--wifiBars',
              '3',
              '--cellularMode',
              'active',
              '--cellularBars',
              '4',
              '--batteryState',
              'charged',
              '--batteryLevel',
              '100',
            ],
          ];
  }
}

const ANDROID_FONT: Record<TextSize, string> = {
  small: '0.85',
  default: '1.0',
  large: '1.15',
  larger: '1.3',
  largest: '1.5',
};

const DEMO = ['shell', 'am', 'broadcast', '-a', 'com.android.systemui.demo', '-e', 'command'];

/**
 * `adb -s <serial> …` argv lists for an Android device. A location needs an
 * emulator (`emu geo fix` takes longitude first); `emulator` says whether
 * this is one.
 */
export function androidConfigureArgs(
  serial: string,
  s: DeviceSetting,
  emulator: boolean,
): string[][] | { error: string } {
  const a = (...rest: string[]): string[] => ['-s', serial, ...rest];
  switch (s.kind) {
    case 'appearance':
      return [a('shell', 'cmd', 'uimode', 'night', s.value === 'dark' ? 'yes' : 'no')];
    case 'text-size':
      return [a('shell', 'settings', 'put', 'system', 'font_scale', ANDROID_FONT[s.value])];
    case 'location':
      if (!emulator)
        return { error: 'a phone keeps its own location - only an emulator can be moved' };
      return [a('emu', 'geo', 'fix', String(s.lon), String(s.lat))];
    case 'status-bar':
      if (s.value === 'reset') return [a(...DEMO, 'exit')];
      return [
        a('shell', 'settings', 'put', 'global', 'sysui_demo_allowed', '1'),
        a(...DEMO, 'enter'),
        a(...DEMO, 'clock', '-e', 'hhmm', '0941'),
        a(...DEMO, 'battery', '-e', 'level', '100', '-e', 'plugged', 'false'),
        a(...DEMO, 'network', '-e', 'wifi', 'show', '-e', 'level', '4'),
        a(...DEMO, 'notifications', '-e', 'visible', 'false'),
      ];
  }
}
