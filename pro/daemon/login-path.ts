import { spawn } from 'node:child_process';

/**
 * The account's login PATH on a Mac host:
 * `daemon.js start` runs under a login `sh -lc`, which reads
 * `/etc/profile` and `~/.profile` - but Homebrew puts itself on PATH in
 * `~/.zprofile` (`brew shellenv`), and version managers in `~/.zshrc`. A
 * terminal's own `zsh -l` reads those; the daemon's `exec`s (git, its hooks)
 * would not. So a darwin daemon asks the account's shell once, the way the app
 * does on this machine (user-path.ts), and lays the answer over its own PATH.
 * Pure node, run beside the daemon's start - never in its way.
 */

/** Marks the PATH in the shell's output: an interactive rc may print anything around it. */
const MARK = '\x1edouble0-path\x1e';

/** How long a timed-out lookup gets between SIGTERM and SIGKILL. */
const KILL_GRACE_MS = 1000;

/**
 * `-ilc` - login and interactive, like a terminal's shell - printing PATH
 * between marks. The line is POSIX sh: a csh / tcsh or nu account shell
 * does not run it as written, prints no marks, and the lookup answers null -
 * the daemon keeps its `sh -lc` PATH, no worse than before.
 */
export function loginPathArgs(): string[] {
  return ['-ilc', `printf '\\036double0-path\\036%s\\036double0-path\\036' "$PATH"`];
}

/** The PATH between the marks, or null when the shell printed none. */
export function parseLoginPath(stdout: string): string | null {
  const start = stdout.indexOf(MARK);
  if (start < 0) return null;
  const end = stdout.indexOf(MARK, start + MARK.length);
  if (end < 0) return null;
  const path = stdout.slice(start + MARK.length, end).trim();
  return path.includes('/') ? path : null;
}

/** `first`'s folders, then `second`'s not already there - order kept, empties dropped. */
export function mergePaths(first: string, second: string | undefined): string {
  const parts = [...first.split(':'), ...(second ? second.split(':') : [])].filter(Boolean);
  return [...new Set(parts)].join(':');
}

/** Ask `shell` for its login PATH; null on any failure or after `timeoutMs`. */
export function resolveLoginPath(opts: {
  shell: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  spawnImpl?: typeof spawn;
}): Promise<string | null> {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const done = (value: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      const child = (opts.spawnImpl ?? spawn)(opts.shell, loginPathArgs(), {
        // No terminal and no input: an rc that waits for one (a tmux attach)
        // gets EOF. Its own process group, so the timeout ends whatever the
        // rc started too - a child holding stdout open would outlive a kill
        // of the shell alone.
        stdio: ['ignore', 'pipe', 'ignore'],
        env: opts.env,
        detached: true,
      });
      const signal = (sig: NodeJS.Signals): void => {
        try {
          if (child.pid) process.kill(-child.pid, sig);
        } catch {
          child.kill(sig);
        }
      };
      // SIGTERM first (an rc's own traps get to clean up), SIGKILL if the
      // group is still there after a grace.
      const timer = setTimeout(() => {
        signal('SIGTERM');
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) signal('SIGKILL');
        }, KILL_GRACE_MS).unref?.();
        done(null);
      }, opts.timeoutMs ?? 5000);
      timer.unref?.();
      child.stdout?.on('data', (chunk: Buffer) => {
        out += chunk.toString();
        // Answered: no need to wait for the rc's stragglers.
        const path = parseLoginPath(out);
        if (path) {
          clearTimeout(timer);
          done(path);
        }
      });
      child.on('error', () => {
        clearTimeout(timer);
        done(null);
      });
      child.on('close', () => {
        clearTimeout(timer);
        done(parseLoginPath(out));
      });
    } catch {
      done(null);
    }
  });
}
