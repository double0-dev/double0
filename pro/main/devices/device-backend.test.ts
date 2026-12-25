import { describe, expect, it } from 'vitest';
import { checkPoint, DeviceError, nativeId, platformOf } from './device-backend';

describe('checkPoint', () => {
  it('accepts coordinates from 0 to 1 inclusive', () => {
    expect(checkPoint(0, 1)).toEqual({ x: 0, y: 1 });
    expect(checkPoint(0.5, 0.25)).toEqual({ x: 0.5, y: 0.25 });
  });

  it('refuses pixels instead of clamping them', () => {
    // Clamped, a pixel tap would land on the screen's edge - a wrong tap that looks valid.
    for (const [x, y] of [
      [120, 300],
      [1.01, 0.5],
      [0.5, -0.01],
    ]) {
      try {
        checkPoint(x, y);
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(DeviceError);
        expect((e as DeviceError).code).toBe('EINVAL');
        expect((e as DeviceError).message).toMatch(/not pixels/);
      }
    }
  });

  it('refuses NaN, infinities and non-numbers', () => {
    for (const [x, y] of [
      [NaN, 0.5],
      [0.5, Infinity],
      ['0.5', 0.5],
      [null, 0.5],
      [undefined, undefined],
    ] as [unknown, unknown][]) {
      expect(() => checkPoint(x, y)).toThrow(/must be numbers/);
    }
  });
});

describe('platformOf / nativeId', () => {
  it('routes an id by its prefix', () => {
    expect(platformOf('ios:ABC')).toBe('ios');
    expect(platformOf('android:emulator-5554')).toBe('android');
    expect(platformOf('ABC')).toBeNull();
    expect(platformOf('IOS:ABC')).toBeNull();
  });

  it('strips the prefix and keeps the rest, colons included', () => {
    expect(nativeId('ios:ABC')).toBe('ABC');
    // A network adb serial carries its own colon.
    expect(nativeId('android:192.168.1.20:5555')).toBe('192.168.1.20:5555');
    expect(nativeId('plain')).toBe('plain');
  });
});
