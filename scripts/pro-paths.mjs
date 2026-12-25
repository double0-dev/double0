/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain ESM
   build script, no type annotations; typed for consumers in pro-paths.d.mts */
import { resolve } from 'node:path';

/**
 * The four `@pro/*` entry modules, one per composition root (main, preload,
 * renderer, daemon). One module for every consumer - electron.vite.config.ts,
 * vitest.config.ts and the remote runtime's esbuild call - so the three can
 * never disagree.
 */
export function proAliases(root) {
  return Object.fromEntries(
    ['main', 'preload', 'renderer', 'daemon'].map((entry) => [
      `@pro/${entry}`,
      resolve(root, 'pro', entry, 'index.ts'),
    ]),
  );
}
