import { describe, expect, it } from 'vitest';
// The build-time env plumbing for the main bundle (scripts/main-env.mjs): a
// packaged app has no .env and no VITE_* in its environment, so an official
// build that lost its flag would open an empty data folder - silently.
import { MAIN_ENV_KEYS, checkMainBundle, mainEnvDefines } from '../../scripts/main-env.mjs';

describe('mainEnvDefines', () => {
  it('turns the VITE_* keys main reads into process.env defines with JSON literals', () => {
    const defines = mainEnvDefines({
      VITE_OFFICIAL_BUILD: ' 1 ',
      VITE_DESKTOP_PROTOCOL: 'com.example.app',
      VITE_RELEASES_FEED_URL: 'not-for-main',
    });
    expect(defines).toEqual({
      'process.env.VITE_OFFICIAL_BUILD': '"1"',
      'process.env.VITE_DESKTOP_PROTOCOL': '"com.example.app"',
    });
    expect(Object.keys(defines)).toHaveLength(MAIN_ENV_KEYS.length);
  });

  it('takes the keys to bake from the caller', () => {
    const defines = mainEnvDefines({ VITE_EXTRA_URL: 'https://extra.example.test' }, [
      ...MAIN_ENV_KEYS,
      'VITE_EXTRA_URL',
    ]);
    expect(defines['process.env.VITE_EXTRA_URL']).toBe('"https://extra.example.test"');
    expect(mainEnvDefines({ VITE_EXTRA_URL: 'x' })).not.toHaveProperty(
      'process.env.VITE_EXTRA_URL',
    );
  });

  it('defines unset or blank keys as the literal undefined, so no process.env read survives', () => {
    const defines = mainEnvDefines({ VITE_OFFICIAL_BUILD: '' });
    expect(Object.keys(defines)).toHaveLength(MAIN_ENV_KEYS.length);
    expect(defines['process.env.VITE_OFFICIAL_BUILD']).toBe('undefined');
    expect(defines['process.env.VITE_DESKTOP_PROTOCOL']).toBe('undefined');
  });
});

describe('checkMainBundle', () => {
  it('reports every process.env.VITE_* read that survived bundling, once each', () => {
    const src =
      'const a = process.env.VITE_EXTRA_URL ?? "x"; const b = process.env.VITE_EXTRA_URL;';
    expect(checkMainBundle(src)).toEqual([
      'main bundle still reads process.env.VITE_EXTRA_URL at runtime',
    ]);
  });
  it('wants the official-build flag exactly when the build was asked for one', () => {
    const official = 'resolveAppEnv({ packaged: app.isPackaged, officialBuild: "1" })';
    const local = 'resolveAppEnv({ packaged: app.isPackaged, officialBuild: void 0 })';
    expect(checkMainBundle(official, { official: true })).toEqual([]);
    expect(checkMainBundle(local)).toEqual([]);
    expect(checkMainBundle(local, { official: true })).toHaveLength(1);
    expect(checkMainBundle(official)).toHaveLength(1);
  });
});
