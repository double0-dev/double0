#!/usr/bin/env node
// Fail unless the built remote daemon runtime is complete:
// the bundle requires nothing from
// node_modules but the pty package, and every offered host platform has its
// pty builds.
//
//   node scripts/check-remote-runtime.mjs [--dir out/main/remote] [--allow-missing-downloads]
//
// `pnpm build` passes --allow-missing-downloads: a local build made offline
// (no GitHub for the macOS pty builds) still works for this machine and for
// Linux hosts, and connecting a Mac host then refuses with a clear reason
// (runtime-install.ts › missingPty). The release paths run the check strict.
import { checkRemoteRuntime, isDownloadProblem } from '../pro/scripts/remote-runtime.mjs';

const i = process.argv.indexOf('--dir');
const dir = i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : 'out/main/remote';
const lenient = process.argv.includes('--allow-missing-downloads');
const problems = checkRemoteRuntime(dir);
const fatal = lenient ? problems.filter((p) => !isDownloadProblem(p)) : problems;
for (const p of problems) console.error(`${fatal.includes(p) ? '✖' : '!'} ${p}`);
if (fatal.length > 0) process.exit(1);
console.log(
  `✓ remote runtime in ${dir}${problems.length > 0 ? ' (macOS pty builds missing - Mac hosts are refused)' : ''}`,
);
