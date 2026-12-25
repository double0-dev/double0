import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HostRuntime } from '../../../src/main/host-runtime';
import {
  PROVIDER_HOST_KEYS,
  hasPinnedKeys,
  sshServerOf,
  trustProviderHostKey,
} from './provider-host-keys';

/**
 * The fingerprints each service publishes beside its keys (GitHub's
 * `ssh_key_fingerprints` in https://api.github.com/meta, GitLab's docs page,
 * Bitbucket's support page), read 2026-11-01 - a separate source from the
 * key bodies, so a key mangled in the table fails here.
 */
const PUBLISHED: Record<string, string[]> = {
  'github.com': [
    'SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU',
    'SHA256:p2QAMXNIC1TJYWeIOttrVc98/R1BUFWu3/LiyKgUfQM',
    'SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s',
  ],
  'gitlab.com': [
    'SHA256:eUXGGm1YGsMAS7vkcx6JOJdOGHPem5gQp4taiCfCLB8',
    'SHA256:HbW3g8zUjNSksFbqTiUWPWg2Bq1x8xdGUrliXFzSnUw',
    'SHA256:ROQFvPThGrW4RuWLoL9tq9I9zJ42fK4XywyRtbOz/EQ',
  ],
  'bitbucket.org': [
    'SHA256:ybgmFkzwOSotHTHLJgHO0QN8L0xErw6vd0VhFA9m3SM',
    'SHA256:FC73VB6C4OQLSCrjEayhMp9UMxS97caD/Yyi2bhW/J0',
    'SHA256:46OSHA1Rmj8E8ERTC6xkNcmGOw9oFxYr0WF6zWW8l1E',
  ],
};

describe('PROVIDER_HOST_KEYS', () => {
  it('holds exactly the keys whose fingerprints the services publish', () => {
    expect(Object.keys(PROVIDER_HOST_KEYS).sort()).toEqual(Object.keys(PUBLISHED).sort());
    for (const [server, keys] of Object.entries(PROVIDER_HOST_KEYS)) {
      const listed = execFileSync('ssh-keygen', ['-lf', '-'], {
        input: keys.map((k) => `${server} ${k}`).join('\n') + '\n',
      }).toString();
      const prints = [...listed.matchAll(/SHA256:\S+/g)].map((m) => m[0]);
      expect(prints.sort(), server).toEqual([...PUBLISHED[server]].sort());
    }
  });
});

describe('sshServerOf', () => {
  it('names the server of an scp-form or ssh:// URL on port 22', () => {
    expect(sshServerOf('git@github.com:acme/production-pipeline.git')).toBe('github.com');
    expect(sshServerOf('ssh://git@GitLab.com/acme/production-pipeline')).toBe('gitlab.com');
    expect(sshServerOf('ssh://git@bitbucket.org:22/acme/x.git')).toBe('bitbucket.org');
    expect(sshServerOf('github.com:acme/x')).toBe('github.com');
  });

  it('names nothing for https, another port or a local path', () => {
    expect(sshServerOf('https://github.com/acme/x.git')).toBeNull();
    expect(sshServerOf('ssh://git@ssh.github.com:443/acme/x.git')).toBeNull();
    expect(sshServerOf('/srv/git/x.git')).toBeNull();
    expect(sshServerOf('file:///srv/git/x.git')).toBeNull();
    // git's `git+ssh://` spelling is left to git's own host-key answer.
    expect(sshServerOf('git+ssh://git@github.com/acme/x.git')).toBeNull();
  });

  it('pins only the hosting services', () => {
    expect(hasPinnedKeys('github.com')).toBe(true);
    expect(hasPinnedKeys('git.example.com')).toBe(false);
    expect(hasPinnedKeys('toString')).toBe(false);
    expect(hasPinnedKeys('[github.com]:2222')).toBe(false);
    expect(hasPinnedKeys('GitHub.com')).toBe(false);
    expect(hasPinnedKeys(null)).toBe(false);
  });
});

describe('trustProviderHostKey (the host script under a real sh)', () => {
  let home: string;
  let calls: string[][];
  /** What the stand-in `ssh -G` prints; null = the name resolves to itself on port 22. */
  let resolved: string | null;

  /**
   * A runtime that runs `sh` here with HOME in a scratch folder and a
   * stand-in `ssh` first on PATH: the real `ssh -G` reads this account's own
   * ~/.ssh/config (by the passwd home, not $HOME), which may alias github.com.
   */
  const runtime = (): HostRuntime =>
    ({
      remote: { hostId: 'h1' },
      exec: (file: string, args: string[]) => {
        calls.push([file, ...args]);
        return new Promise((resolve) => {
          const bin = join(home, 'fake-bin');
          mkdirSync(bin, { recursive: true });
          writeFileSync(
            join(bin, 'ssh'),
            resolved === null
              ? '#!/bin/sh\n[ "$1" = -G ] || exit 2\nprintf "user git\\nhostname %s\\nport 22\\n" "$2"\n'
              : `#!/bin/sh\ncat <<'EOF'\n${resolved}\nEOF\n`,
            { mode: 0o755 },
          );
          const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH ?? ''}` };
          execFile(file, args, { env }, (err, stdout, stderr) =>
            resolve({
              code: err ? ((err as { code?: number }).code ?? 1) : 0,
              stdout: String(stdout),
              stderr: String(stderr),
            }),
          );
        });
      },
    }) as unknown as HostRuntime;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'd0-hostkeys-'));
    calls = [];
    resolved = null;
  });
  afterEach(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));

  const knownHosts = () => join(home, '.ssh', 'known_hosts');

  it('creates ~/.ssh 0700 and a 0600 known_hosts holding the pinned keys', async () => {
    expect(await trustProviderHostKey(runtime(), 'github.com')).toBe('added');
    expect(statSync(join(home, '.ssh')).mode & 0o777).toBe(0o700);
    expect(statSync(knownHosts()).mode & 0o777).toBe(0o600);
    const lines = readFileSync(knownHosts(), 'utf8').trim().split('\n');
    expect(lines).toEqual(PROVIDER_HOST_KEYS['github.com'].map((k) => `github.com ${k}`));
    // ssh's own lookup finds them.
    execFileSync('ssh-keygen', ['-F', 'github.com', '-f', knownHosts()]);
  });

  it('appends beside the entries already there and adds nothing twice', async () => {
    mkdirSync(join(home, '.ssh'), { mode: 0o700 });
    writeFileSync(knownHosts(), `gitlab.com ${PROVIDER_HOST_KEYS['gitlab.com'][0]}\n`, {
      mode: 0o600,
    });
    expect(await trustProviderHostKey(runtime(), 'github.com')).toBe('added');
    expect(await trustProviderHostKey(runtime(), 'github.com')).toBe('known');
    expect(await trustProviderHostKey(runtime(), 'gitlab.com')).toBe('known');
    const text = readFileSync(knownHosts(), 'utf8');
    expect(text.startsWith('gitlab.com ')).toBe(true);
    expect(text.match(/^github\.com /gm)).toHaveLength(3);
  });

  it('never replaces a key the host already has for the service, so a changed key still fails', async () => {
    // Another key filed under github.com (a hashed entry, as HashKnownHosts writes).
    mkdirSync(join(home, '.ssh'), { mode: 0o700 });
    writeFileSync(knownHosts(), `github.com ${PROVIDER_HOST_KEYS['gitlab.com'][0]}\n`);
    execFileSync('ssh-keygen', ['-H', '-f', knownHosts()], { stdio: 'ignore' });
    const before = readFileSync(knownHosts(), 'utf8');
    expect(before).not.toContain('github.com');
    expect(await trustProviderHostKey(runtime(), 'github.com')).toBe('known');
    expect(readFileSync(knownHosts(), 'utf8')).toBe(before);
  });

  it("leaves a name the host's ssh config sends elsewhere alone - a mirror, a key alias, another port", async () => {
    for (const config of [
      'hostname git-mirror.example.test\nport 22',
      'hostname github.com\nport 22\nhostkeyalias github-mirror',
      'hostname github.com\nport 443',
    ]) {
      resolved = config;
      expect(await trustProviderHostKey(runtime(), 'github.com'), config).toBe('redirected');
    }
    // Not even ~/.ssh was created.
    expect(() => statSync(join(home, '.ssh'))).toThrow();
    // An alias equal to the name itself is no redirect.
    resolved = 'hostname github.com\nport 22\nhostkeyalias github.com';
    expect(await trustProviderHostKey(runtime(), 'github.com')).toBe('added');
  });

  it('runs nothing for a server without pinned keys', async () => {
    expect(await trustProviderHostKey(runtime(), 'git.example.com')).toBe('unpinned');
    expect(await trustProviderHostKey(runtime(), null)).toBe('unpinned');
    expect(calls).toEqual([]);
  });

  it('reports a failed write instead of throwing', async () => {
    writeFileSync(join(home, '.ssh'), 'a file where the folder should be');
    expect(await trustProviderHostKey(runtime(), 'github.com')).toBe('failed');
  });
});
