#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain ESM
   build script, no type annotations; typed for the tests in release-targets.d.mts */
// The installers GitHub builds, one target per OS, and the matrix the release
// and trial workflows run: every target builds on its own OS - the terminal's
// pty module has no prebuilt for this Electron and node-gyp does not
// cross-compile between systems. Both mac architectures come from one run: the
// updater reads a single latest-mac.yml that has to list both.
//
//   node scripts/release-targets.mjs mac win linux   → {"include":[…]} on stdout
//
// `yml` is the feed file electron-builder writes for the target.

import { isMain } from './is-main.mjs';

export const TARGETS = [
  { name: 'mac', os: 'macos-latest', flags: '--mac --arm64 --x64', yml: 'latest-mac.yml' },
  { name: 'win', os: 'windows-latest', flags: '--win --x64', yml: 'latest.yml' },
  { name: 'linux', os: 'ubuntu-latest', flags: '--linux --x64', yml: 'latest-linux.yml' },
];

/** The workflow matrix for the named targets: catalog order, each once, empty words ignored. */
export function releaseMatrix(names) {
  const wanted = new Set(names.map((n) => n.trim()).filter(Boolean));
  const known = TARGETS.map((t) => t.name);
  const unknown = [...wanted].filter((n) => !known.includes(n));
  if (unknown.length > 0) {
    throw new Error(`unknown target(s): ${unknown.join(', ')} - one of ${known.join(', ')}`);
  }
  if (wanted.size === 0) throw new Error('no target selected');
  return { include: TARGETS.filter((t) => wanted.has(t.name)) };
}

export function main(argv = process.argv.slice(2)) {
  try {
    console.log(JSON.stringify(releaseMatrix(argv)));
    return 0;
  } catch (err) {
    console.error(`✖ ${err.message}`);
    return 2;
  }
}

if (isMain(import.meta.url)) {
  process.exit(main());
}
