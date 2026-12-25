/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain ESM
   build script, no type annotations; typed for consumers in build.d.mts */
// What the app adds to electron.vite.config.ts, which loads this
// module only when pro/ is there: the
// packages bundled into main and the files that ship beside it.
import { createHash } from 'node:crypto';
import { cpSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

/**
 * Pro's packages main imports at launch, bundled into it like core's
 * (MAIN_BUNDLED_DEPS in electron.vite.config.ts). None today.
 */
export const PRO_MAIN_BUNDLED_DEPS = [];

/**
 * Main-build plugins of the app: the device tab's iOS helper
 * sources go next to main
 * as plain files - the app compiles them on the user's Mac with their Xcode,
 * so they ship unpacked (`asarUnpack: out/main/device/**`).
 */
export function mainPlugins(root) {
  return [
    {
      name: 'device-helper-sources',
      apply: 'build',
      writeBundle(options) {
        if (!options.dir) return;
        const dest = resolve(options.dir, 'device', 'ios-helper');
        rmSync(dest, { recursive: true, force: true });
        cpSync(resolve(root, 'pro', 'native', 'ios-helper'), dest, {
          recursive: true,
          // Test sources and a local build folder never ship.
          filter: (src) => !/[\\/](Tests|build)([\\/]|$)/.test(src.slice(root.length)),
        });
        // The Android screen server: the pinned jar, its pins and licence.
        const scrcpy = resolve(options.dir, 'device', 'scrcpy');
        rmSync(scrcpy, { recursive: true, force: true });
        cpSync(resolve(root, 'pro', 'resources', 'device', 'scrcpy'), scrcpy, { recursive: true });
        // What a package must hold (scripts/check-app-asar.mjs reads it).
        writeFileSync(
          resolve(options.dir, 'device', 'files.json'),
          JSON.stringify(fileManifest(resolve(options.dir, 'device')), null, 1),
        );
      },
    },
  ];
}

/**
 * Pro's own main-build entries, beside core's `index` / `daemon` /
 * `db-worker`: the usage insights worker thread,
 * out/main/usage-insights-worker.js.
 * Imports no Electron.
 */
export function mainEntries(root) {
  return {
    'usage-insights-worker': resolve(root, 'pro', 'main', 'usage-insights', 'insights-worker.ts'),
  };
}

/** Code shipped outside node_modules, for the open-source notices: the iOS helper and the Android screen server. */
export const NOTICE_DIRS = ['pro/native/ios-helper', 'pro/resources/device/scrcpy'];

/** Every file under `dir` (the manifest itself left out), by path, with its sha256. */
function fileManifest(dir) {
  const files = {};
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = resolve(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name !== 'files.json')
        files[relative(dir, p).split('\\').join('/')] = createHash('sha256')
          .update(readFileSync(p))
          .digest('hex');
    }
  };
  walk(dir);
  return { files };
}
