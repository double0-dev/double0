/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain ESM
   build script, no type annotations; typed for consumers in main-env.d.mts */
// Which VITE_* values the MAIN bundle needs baked in, and the check that proves
// they were.
//
// main reads these as plain `process.env.VITE_*`, and nothing sets them in a
// packaged app: unless the bundler inlines them at build time, an official
// build does not know it is one. electron.vite.config.ts turns
// `mainEnvDefines(loadEnv(...))` into `define` entries; check-main-bundle.mjs
// runs `checkMainBundle` over out/main/index.js after every build so a
// regression fails the build instead of the release.
// Pure helpers, covered by src/main/main-env.test.ts.

/** The keys main reads. */
export const MAIN_ENV_KEYS = ['VITE_OFFICIAL_BUILD', 'VITE_DESKTOP_PROTOCOL'];

/**
 * `define` map for the main bundle: `process.env.<key>` → the literal value,
 * or the literal `undefined` when the key is unset - a packaged app never has
 * these in its environment anyway, so the code's fallback
 * behaves the same and no `process.env.VITE_*` read survives bundling.
 */
export function mainEnvDefines(env, keys = MAIN_ENV_KEYS) {
  const out = {};
  for (const key of keys) {
    const value = env?.[key];
    out[`process.env.${key}`] =
      typeof value === 'string' && value.trim() !== '' ? JSON.stringify(value.trim()) : 'undefined';
  }
  return out;
}

/**
 * Problems with a built main bundle: any surviving `process.env.VITE_*` read
 * (not inlined), and an official-build flag that is not what the build was
 * asked for - an official build without it would open a new, empty data folder
 * for every user. Empty array = fine.
 */
export function checkMainBundle(source, { official = false } = {}) {
  const problems = [];
  const leaked = source.match(/process\.env\.VITE_[A-Z0-9_]+/g);
  if (leaked) {
    problems.push(`main bundle still reads ${[...new Set(leaked)].join(', ')} at runtime`);
  }
  const isOfficial = /officialBuild:\s*["'`]1["'`]/.test(source);
  if (isOfficial !== official) {
    problems.push(
      official
        ? 'main bundle does not carry the official-build flag (VITE_OFFICIAL_BUILD=1)'
        : 'main bundle carries the official-build flag, but VITE_OFFICIAL_BUILD is not 1',
    );
  }
  return problems;
}
