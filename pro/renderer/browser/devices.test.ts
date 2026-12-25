import { describe, expect, it } from 'vitest';
import { DEVICE_PRESETS, devicePreset, fitDevice } from './devices';

describe('fitDevice', () => {
  it('never scales a device up', () => {
    expect(fitDevice({ width: 393, height: 852 }, { width: 2000, height: 2000 })).toEqual({
      width: 393,
      height: 852,
      zoom: 1,
    });
  });

  it('scales down to the tighter side, leaving room for the readout', () => {
    // 852 tall into 678 - 48 - 28 = 602 → 0.70.
    const fit = fitDevice({ width: 393, height: 852 }, { width: 494, height: 678 });
    expect(fit.zoom).toBe(0.7);
    expect(fit.height).toBeLessThanOrEqual(602);
  });

  it('swaps the sides when rotated', () => {
    const fit = fitDevice({ width: 393, height: 852 }, { width: 2000, height: 2000 }, true);
    expect(fit).toMatchObject({ width: 852, height: 393 });
  });

  it('has unique preset ids', () => {
    expect(new Set(DEVICE_PRESETS.map((d) => d.id)).size).toBe(DEVICE_PRESETS.length);
    expect(devicePreset('iphone-15')?.width).toBe(393);
    expect(devicePreset('nope')).toBeNull();
  });
});
