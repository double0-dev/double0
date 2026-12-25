import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppAgent } from './app-agent';

/**
 * double0's own agent, driven for real: `ssh-agent` + `ssh-add` over scratch
 * keys made here by `ssh-keygen` (never this machine's keys or agent).
 */
describe.skipIf(process.platform === 'win32')('AppAgent', () => {
  let base: string;
  let keys: string[];
  let agent: AppAgent | null;

  const makeKey = (name: string): string => {
    const file = join(base, name);
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', name, '-f', file, '-q']);
    return file;
  };
  /** What the agent holds, by comment. */
  const held = (sock: string): string[] => {
    try {
      return execFileSync('ssh-add', ['-l'], {
        env: { ...process.env, SSH_AUTH_SOCK: sock },
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .toString()
        .trim()
        .split('\n')
        .map((l) => l.split(' ')[2])
        .sort();
    } catch {
      return [];
    }
  };

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'd0-app-agent-'));
    keys = [];
    agent = new AppAgent({ keyFiles: () => keys, baseDir: () => base });
  });
  afterEach(() => {
    agent?.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });

  it('holds exactly the connected accounts keys, in a private folder', async () => {
    keys = [makeKey('double0-github'), makeKey('double0-gitlab')];
    const sock = await agent!.socket();
    expect(sock).toBeTruthy();
    expect(held(sock!)).toEqual(['double0-github', 'double0-gitlab']);
    const folder = join(sock!, '..');
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    // Asked again: the same agent, nothing reloaded.
    expect(await agent!.socket()).toBe(sock);
  });

  it('follows the keys: a removed account drops its key, a new key replaces the old', async () => {
    const github = makeKey('double0-github');
    const gitlab = makeKey('double0-gitlab');
    keys = [github, gitlab];
    const sock = (await agent!.socket())!;
    keys = [github];
    expect(await agent!.socket()).toBe(sock);
    expect(held(sock)).toEqual(['double0-github']);
    // Regenerated under the same path (removed and made again).
    rmSync(github);
    rmSync(`${github}.pub`);
    execFileSync('ssh-keygen', [
      '-t',
      'ed25519',
      '-N',
      '',
      '-C',
      'double0-github-2',
      '-f',
      github,
      '-q',
    ]);
    utimesSync(github, new Date(), new Date(Date.now() + 5000));
    await agent!.socket();
    expect(held(sock)).toEqual(['double0-github-2']);
  });

  it('offers nothing without a key - the caller forwards the user agent instead', async () => {
    expect(await agent!.socket()).toBeNull();
    keys = [join(base, 'missing-key')];
    expect(await agent!.socket()).toBeNull();
    // No agent was started for nothing.
    expect(readdirSync(base)).toEqual([]);
  });

  it('never runs on Windows (agents are named pipes there)', async () => {
    keys = [makeKey('double0-github')];
    const win = new AppAgent({ keyFiles: () => keys, baseDir: () => base, platform: 'win32' });
    expect(await win.socket()).toBeNull();
  });

  it('stops the agent and removes its folder on close', async () => {
    keys = [makeKey('double0-github')];
    const sock = (await agent!.socket())!;
    agent!.close();
    expect(existsSync(join(sock, '..'))).toBe(false);
    expect(held(sock)).toEqual([]);
    expect(await agent!.socket()).toBeNull();
  });
});
