import { describe, expect, it } from 'vitest';
import { androidConfigureArgs, describeSetting, iosConfigureArgs, parseSetting } from './configure';

describe('parseSetting', () => {
  it('reads each setting in one vocabulary for both platforms', () => {
    expect(parseSetting('appearance', 'Dark')).toEqual({ kind: 'appearance', value: 'dark' });
    expect(parseSetting('text-size', 'larger')).toEqual({ kind: 'text-size', value: 'larger' });
    expect(parseSetting('location', '46.05, 14.51')).toEqual({
      kind: 'location',
      lat: 46.05,
      lon: 14.51,
    });
    expect(parseSetting('status-bar', 'clean')).toEqual({ kind: 'status-bar', value: 'clean' });
  });

  it('refuses anything else with the values it takes - nothing unchecked reaches a shell', () => {
    // A value goes on a simctl / adb command line: only known words and numbers pass.
    expect(parseSetting('appearance', 'dim')).toEqual({ error: 'appearance is light or dark' });
    expect(parseSetting('text-size', 'huge; reboot')).toHaveProperty('error');
    expect(parseSetting('location', '91,0')).toHaveProperty('error');
    expect(parseSetting('location', '0,181')).toHaveProperty('error');
    expect(parseSetting('location', '1,2;id')).toHaveProperty('error');
    expect(parseSetting('locale', 'it')).toHaveProperty('error');
    expect(parseSetting('appearance', undefined)).toHaveProperty('error');
  });

  it('describes a setting for the answer', () => {
    expect(describeSetting({ kind: 'location', lat: 1, lon: 2 })).toBe('location 1,2');
    expect(describeSetting({ kind: 'appearance', value: 'dark' })).toBe('appearance dark');
  });
});

describe('the iOS command lines', () => {
  it('maps every setting to simctl on the device by udid', () => {
    expect(iosConfigureArgs('U', { kind: 'appearance', value: 'dark' })).toEqual([
      ['ui', 'U', 'appearance', 'dark'],
    ]);
    // iOS's own default text size is "large".
    expect(iosConfigureArgs('U', { kind: 'text-size', value: 'default' })).toEqual([
      ['ui', 'U', 'content_size', 'large'],
    ]);
    expect(iosConfigureArgs('U', { kind: 'location', lat: 46.05, lon: 14.51 })).toEqual([
      ['location', 'U', 'set', '46.05,14.51'],
    ]);
    expect(iosConfigureArgs('U', { kind: 'status-bar', value: 'reset' })).toEqual([
      ['status_bar', 'U', 'clear'],
    ]);
    const clean = iosConfigureArgs('U', { kind: 'status-bar', value: 'clean' })[0];
    expect(clean.slice(0, 3)).toEqual(['status_bar', 'U', 'override']);
    expect(clean).toContain('9:41');
  });
});

describe('the Android command lines', () => {
  it('maps every setting to adb on the serial', () => {
    expect(
      androidConfigureArgs('emulator-5554', { kind: 'appearance', value: 'dark' }, true),
    ).toEqual([['-s', 'emulator-5554', 'shell', 'cmd', 'uimode', 'night', 'yes']]);
    expect(androidConfigureArgs('X', { kind: 'text-size', value: 'larger' }, false)).toEqual([
      ['-s', 'X', 'shell', 'settings', 'put', 'system', 'font_scale', '1.3'],
    ]);
    // `emu geo fix` takes the longitude first.
    expect(
      androidConfigureArgs('emulator-5554', { kind: 'location', lat: 46.05, lon: 14.51 }, true),
    ).toEqual([['-s', 'emulator-5554', 'emu', 'geo', 'fix', '14.51', '46.05']]);
  });

  it('refuses to move a phone (only an emulator has a settable location)', () => {
    expect(
      androidConfigureArgs('R5CT', { kind: 'location', lat: 1, lon: 2 }, false),
    ).toHaveProperty('error');
  });

  it('enters demo mode for a clean status bar and leaves it on reset', () => {
    const clean = androidConfigureArgs(
      'X',
      { kind: 'status-bar', value: 'clean' },
      true,
    ) as string[][];
    expect(clean[0]).toEqual([
      '-s',
      'X',
      'shell',
      'settings',
      'put',
      'global',
      'sysui_demo_allowed',
      '1',
    ]);
    expect(clean.some((a) => a.includes('0941'))).toBe(true);
    const reset = androidConfigureArgs(
      'X',
      { kind: 'status-bar', value: 'reset' },
      true,
    ) as string[][];
    expect(reset).toHaveLength(1);
    expect(reset[0].at(-1)).toBe('exit');
  });
});
