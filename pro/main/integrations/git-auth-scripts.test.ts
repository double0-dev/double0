import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { gitBashPath } from '@main/claude-status-hooks';

/**
 * The two shell helpers that let app-spawned git authenticate through a
 * connected GitHub/GitLab account (see integrations.ts): the askpass script,
 * which answers git's HTTPS credential prompts, and the ssh wrapper, which
 * picks the managed key for a provider's host.
 *
 * These are the credential-handling boundary, so they are tested by ACTUALLY
 * RUNNING them through /bin/sh against the prompt strings git really produces
 * - not by asserting on their source text. Both used to substring-match the
 * host (`*github.com*`), which handed the real token to any remote whose name
 * merely contained it.
 */

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => false },
  net: { fetch: vi.fn() },
  shell: { openExternal: vi.fn() },
}));

const { GIT_AUTH_SCRIPTS } = await import('./integrations');

/**
 * The `sh` git runs the scripts with. Git for Windows has no /bin/sh: it uses
 * its own `usr\bin\sh.exe` - never the `bin\bash.exe` launcher, which puts
 * Git's folders first on PATH and so hides the fake `ssh` below.
 */
function gitSh(): string {
  if (process.platform !== 'win32') return '/bin/sh';
  const bash = gitBashPath(process.env, existsSync);
  const sh = bash?.replace(/[\\/]bin[\\/]bash\.exe$/i, '\\usr\\bin\\sh.exe');
  return sh && existsSync(sh) ? sh : '';
}
const SH = gitSh();

/** `env` with `dir` first on PATH - Windows names the variable `Path`. */
function withPathDir(env: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  return { ...env, [key]: `${dir}${delimiter}${env[key] ?? ''}` };
}

const DIR = mkdtempSync(join(tmpdir(), 'double0-auth-scripts-'));
const askpass = join(DIR, 'askpass.sh');

const GH_USER = 'emmaw';
const GH_TOKEN = 'gh-token-must-not-leak';
const GL_USER = 'jcarter';
const GL_TOKEN = 'gl-token-must-not-leak';

beforeAll(() => {
  writeFileSync(askpass, GIT_AUTH_SCRIPTS.askpass, { mode: 0o700 });
  chmodSync(askpass, 0o700);
});
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/**
 * Run the askpass script on one prompt. Returns what it printed (trimmed), or
 * null when it refused (non-zero exit - git then falls back to its own
 * credential handling).
 */
function ask(prompt: string): string | null {
  try {
    return execFileSync(SH, [askpass, prompt], {
      encoding: 'utf8',
      env: {
        ...process.env,
        DOUBLE0_GH_USER: GH_USER,
        DOUBLE0_GH_TOKEN: GH_TOKEN,
        DOUBLE0_GL_USER: GL_USER,
        DOUBLE0_GL_TOKEN: GL_TOKEN,
      },
    }).trim();
  } catch {
    return null;
  }
}

/**
 * The exact shapes git uses: `<What> for '<proto>://[user@]<host>[/path]': `
 * (the path only appears with credential.useHttpPath=true).
 */
const userPrompt = (url: string): string => `Username for '${url}': `;
const passPrompt = (url: string): string => `Password for '${url}': `;

describe.skipIf(!SH)('askpass script', () => {
  it('answers the real provider hosts', () => {
    expect(ask(userPrompt('https://github.com'))).toBe(GH_USER);
    expect(ask(passPrompt(`https://${GH_USER}@github.com`))).toBe(GH_TOKEN);
    expect(ask(userPrompt('https://gitlab.com'))).toBe(GL_USER);
    expect(ask(passPrompt(`https://${GL_USER}@gitlab.com`))).toBe(GL_TOKEN);
  });

  it('still answers when credential.useHttpPath puts a path in the prompt', () => {
    expect(ask(passPrompt(`https://${GH_USER}@github.com/acme/production-pipeline.git`))).toBe(
      GH_TOKEN,
    );
    expect(ask(userPrompt('https://gitlab.com/acme/production-pipeline.git'))).toBe(GL_USER);
  });

  it('answers a provider host given with an explicit port', () => {
    expect(ask(passPrompt(`https://${GH_USER}@github.com:443`))).toBe(GH_TOKEN);
  });

  // The bug this file exists for: `Password*github.com*` matched any host with
  // the provider's name as a SUFFIX, so a push to a hostile remote sent the PAT.
  it('refuses a host that merely ends with the provider host', () => {
    expect(ask(passPrompt('https://github.com.evil.example'))).toBeNull();
    expect(ask(passPrompt(`https://${GH_USER}@github.com.evil.example`))).toBeNull();
    expect(ask(userPrompt('https://gitlab.com.evil.example'))).toBeNull();
  });

  // The nastier variant: the provider host sits in the URL's userinfo, so the
  // remote reads as "github.com" at a glance but resolves to the attacker.
  it('refuses a host spoofed into the userinfo', () => {
    expect(ask(passPrompt('https://github.com@evil.example'))).toBeNull();
    expect(ask(passPrompt('https://gitlab.com@evil.example'))).toBeNull();
    // …including when a '@' also appears in the password portion.
    expect(ask(passPrompt('https://github.com:p@ss@evil.example'))).toBeNull();
  });

  it('refuses a host that merely starts with, or contains, the provider host', () => {
    expect(ask(passPrompt('https://github.com-evil.example'))).toBeNull();
    expect(ask(passPrompt('https://evil.example/github.com'))).toBeNull();
    expect(ask(passPrompt('https://notgithub.com'))).toBeNull();
  });

  it('refuses unrelated hosts and unparseable prompts', () => {
    expect(ask(passPrompt('https://hetzner.example'))).toBeNull();
    expect(ask('something entirely different')).toBeNull();
    expect(ask('')).toBeNull();
  });

  // An empty env var means "not connected" - answering with a blank line would
  // make git treat it as a real (empty) credential instead of falling through.
  it('refuses when the provider is not connected', () => {
    const out = (() => {
      try {
        return execFileSync(SH, [askpass, passPrompt('https://github.com')], {
          encoding: 'utf8',
          env: { ...process.env, DOUBLE0_GH_USER: '', DOUBLE0_GH_TOKEN: '' },
        }).trim();
      } catch {
        return null;
      }
    })();
    expect(out).toBeNull();
  });
});

describe.skipIf(!SH)('ssh wrapper script', () => {
  /**
   * Run the wrapper with a fake `ssh` on PATH that just echoes its argv, so the
   * test can see whether the managed key was forced (`-i …double0_…`) or the
   * call fell through to a plain ssh. Both key files exist, so only the host
   * comparison decides.
   */
  function runWrapper(args: string[]): string {
    const dir = mkdtempSync(join(tmpdir(), 'double0-ssh-'));
    try {
      const home = join(dir, 'home');
      const sshDir = join(home, '.ssh');
      mkdirSync(sshDir, { recursive: true });
      writeFileSync(join(sshDir, 'double0_github_ed25519'), 'k');
      writeFileSync(join(sshDir, 'double0_gitlab_ed25519'), 'k');

      const bin = join(dir, 'bin');
      mkdirSync(bin, { recursive: true });
      const fakeSsh = join(bin, 'ssh');
      writeFileSync(fakeSsh, '#!/bin/sh\necho "$@"\n', { mode: 0o700 });
      chmodSync(fakeSsh, 0o700);

      const wrapper = join(dir, 'ssh-hosting.sh');
      writeFileSync(wrapper, GIT_AUTH_SCRIPTS.sshWrapper, { mode: 0o700 });
      chmodSync(wrapper, 0o700);

      return execFileSync(SH, [wrapper, ...args], {
        encoding: 'utf8',
        env: withPathDir({ ...process.env, HOME: home }, bin),
      }).trim();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('forces the managed key for the provider hosts', () => {
    expect(runWrapper(['git@github.com', 'git-upload-pack', 'acme/x.git'])).toContain(
      'double0_github_ed25519',
    );
    expect(runWrapper(['git@gitlab.com', 'git-upload-pack', 'acme/x.git'])).toContain(
      'double0_gitlab_ed25519',
    );
    // ssh:// URLs with a port arrive as `-p <port> git@host`.
    expect(runWrapper(['-p', '22', 'git@github.com', 'git-upload-pack'])).toContain(
      'double0_github_ed25519',
    );
  });

  it('does NOT offer the managed key to a look-alike host', () => {
    expect(runWrapper(['git@github.com.evil.example', 'git-upload-pack'])).not.toContain(
      'double0_',
    );
    expect(runWrapper(['git@evil.example', 'git-upload-pack'])).not.toContain('double0_');
    expect(runWrapper(['git@gitlab.com-evil.example', 'git-upload-pack'])).not.toContain(
      'double0_',
    );
  });

  // A remote command is just another argv entry; it must not be host-matched.
  it('does not match on a remote command that mentions a provider host', () => {
    expect(runWrapper(['git@hetzner.example', 'echo github.com'])).not.toContain('double0_');
  });

  it('falls through to plain ssh for every other host', () => {
    const out = runWrapper(['git@hetzner.example', 'git-upload-pack', 'acme/x.git']);
    expect(out).toContain('git@hetzner.example');
    expect(out).not.toContain('IdentitiesOnly');
  });
});
