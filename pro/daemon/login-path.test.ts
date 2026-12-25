import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loginPathArgs, mergePaths, parseLoginPath, resolveLoginPath } from './login-path';

/**
 * A Mac host's login PATH: Homebrew's folders come from the zsh
 * login files, which the daemon's `sh -lc` start never reads.
 */

const scratch: string[] = [];
afterEach(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fakeShell(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'd0-shell-'));
  scratch.push(dir);
  const file = join(dir, 'zsh');
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

describe("the account's login PATH", () => {
  it('reads the PATH between the marks, whatever an rc printed around it', () => {
    expect(
      parseLoginPath(
        'Welcome to build-box\n\x1edouble0-path\x1e/opt/homebrew/bin:/usr/bin\x1edouble0-path\x1elast login',
      ),
    ).toBe('/opt/homebrew/bin:/usr/bin');
    expect(parseLoginPath('no marks here')).toBeNull();
    expect(parseLoginPath('\x1edouble0-path\x1e/usr/bin')).toBeNull();
    expect(parseLoginPath('\x1edouble0-path\x1e\x1edouble0-path\x1e')).toBeNull();
  });

  it("lays the login PATH over the daemon's, without duplicates", () => {
    expect(mergePaths('/opt/homebrew/bin:/usr/bin:/bin', '/usr/bin:/bin:/usr/sbin')).toBe(
      '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin',
    );
    expect(mergePaths('/opt/homebrew/bin', undefined)).toBe('/opt/homebrew/bin');
  });

  it.runIf(process.platform !== 'win32')(
    'asks the shell as a login, interactive shell',
    async () => {
      // The fake prints its arguments' shape and runs the real printf the
      // daemon sends, under a PATH a .zprofile would have set.
      const shell = fakeShell(
        'echo "rc noise"; [ "$1" = "-ilc" ] || exit 9; PATH=/opt/homebrew/bin:/usr/bin:/bin; eval "$2"',
      );
      expect(await resolveLoginPath({ shell, env: { PATH: '/usr/bin:/bin' } })).toBe(
        '/opt/homebrew/bin:/usr/bin:/bin',
      );
      expect(loginPathArgs()[0]).toBe('-ilc');
    },
  );

  it.runIf(process.platform !== 'win32')('gives up on a shell that hangs or fails', async () => {
    expect(
      await resolveLoginPath({ shell: fakeShell('sleep 5'), env: {}, timeoutMs: 200 }),
    ).toBeNull();
    expect(await resolveLoginPath({ shell: fakeShell('exit 1'), env: {} })).toBeNull();
    expect(await resolveLoginPath({ shell: '/nonexistent/zsh', env: {} })).toBeNull();
  });

  it.runIf(process.platform !== 'win32')(
    'ends a lookup that ignores SIGTERM with SIGKILL after a grace',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'd0-pid-'));
      scratch.push(dir);
      const pidFile = join(dir, 'pid');
      const shell = fakeShell(`trap '' TERM; echo $$ > ${pidFile}; while :; do sleep 0.1; done`);
      // Started, and its TERM trap in place, before the lookup times out.
      const lookup = resolveLoginPath({ shell, env: { PATH: '/usr/bin:/bin' }, timeoutMs: 3000 });
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 2500 });
      expect(await lookup).toBeNull();
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      const alive = (): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      // Still there right after SIGTERM (it ignores it)...
      expect(alive()).toBe(true);
      // ...gone once the grace is over.
      await vi.waitFor(() => expect(alive()).toBe(false), { timeout: 3000 });
    },
    10_000,
  );
});
