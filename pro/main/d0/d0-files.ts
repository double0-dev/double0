/**
 * The `d0` files in the private agent-files folder, shared by every build on
 * the machine - the installed app, `pnpm dev`, a host daemon of an older
 * build still draining.
 * The script and the instructions are named by their
 * contents; the launcher sits in a folder of its own named by ITS contents
 * (the app binary and the script it runs), and that folder is what a
 * terminal's PATH names. One shared `d0` was the last writer's: the installed
 * app rewrote it under a dev build's terminals, whose `keptFiles` check saw
 * the file there and never noticed, and `d0 commands` stopped working there.
 *
 * Terminals from earlier builds name `double0-bin` itself on their PATH and
 * their Claude settings name `double0-bin/d0-instructions.md`: both are
 * still written there for a release or two. Pure node, relative imports
 * only - the host's daemon writes its own with it (pro/daemon/host-d0.ts).
 */
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { posixLauncher, windowsLauncher } from './d0-cli';

const named = (stem: string, ext: string, body: string): string =>
  `${stem}-${createHash('sha256').update(body).digest('hex').slice(0, 12)}${ext}`;

export type D0Files = {
  /** What a terminal's PATH gets: this build's launcher folder. */
  binDir: string;
  /** The instructions file this build's agent settings name. */
  instructions: string;
  /** Every file this build relies on (kept-files.ts checks they are all there). */
  files: string[];
};

export function writeD0Files(input: {
  /** The private agent-files folder. */
  root: string;
  /** The Node that runs the script: the app binary, or a host runtime's node. */
  execPath: string;
  platform: NodeJS.Platform;
  script: string;
  instructions: string;
}): D0Files {
  const dir = join(input.root, 'double0-bin');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const instructions = join(dir, named('d0-instructions', '.md', input.instructions));
  writeFileSync(instructions, input.instructions, 'utf8');
  const script = join(dir, named('d0-cli', '.js', input.script));
  writeFileSync(script, input.script, 'utf8');
  const windows = input.platform === 'win32';
  const launcherName = windows ? 'd0.cmd' : 'd0';
  const launcherBody = windows
    ? windowsLauncher(input.execPath, script)
    : posixLauncher(input.execPath, script);
  const binDir = join(dir, named('build', '', launcherBody));
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const write = (path: string, body: string): void => {
    writeFileSync(path, body, 'utf8');
    if (!windows) chmodSync(path, 0o755);
  };
  const launcher = join(binDir, launcherName);
  write(launcher, launcherBody);
  // The names earlier builds' terminals still read (not checked: another
  // build may own them now, and this build's terminals never use them).
  write(join(dir, launcherName), launcherBody);
  writeFileSync(join(dir, 'd0-instructions.md'), input.instructions, 'utf8');
  return { binDir, instructions, files: [instructions, script, launcher] };
}
