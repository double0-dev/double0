import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from '../../../src/main/ipc-util';
import { localRuntime, type ExecOptions, type HostRuntime } from '../../../src/main/host-runtime';
import { ipcMain as electronIpcMain } from 'electron';

/** The mocked `ipcMain`: a registrar's shape (pro-ipc.ts), ungated here. */
const testIpc = electronIpcMain;

/**
 * `projects:origins` / `projects:scanHost`: the host
 * side is the real `sh` script run on this machine through a recording
 * runtime standing in for the host's (HOME pointed at a scratch home), so
 * the depth, the folder budget and the record format are what a host runs.
 */

const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, payload: unknown) => unknown) =>
      handlers.set(channel, fn),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

const { registerProjectsOriginsIpc, SCAN_MAX_FOLDERS, SCAN_TIMEOUT_MS, ORIGINS_TIMEOUT_MS } =
  await import('./projects-origins');

const trusted = (() => {
  const mainFrame = { url: `${APP_ORIGIN}/index.html` };
  return { senderFrame: mainFrame, sender: { mainFrame, id: 1 } };
})();
const foreign = (() => {
  const mainFrame = { url: 'https://evil.example/' };
  return { senderFrame: mainFrame, sender: { mainFrame, id: 2 } };
})();
const call = <T>(channel: string, payload: unknown, event: unknown = trusted): Promise<T> =>
  Promise.resolve(handlers.get(channel)!(event, payload)) as Promise<T>;

let scratch: string;
let home: string;
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' });

/** A checkout at `path` with `origin` (none when null). */
function repo(path: string, origin: string | null): void {
  mkdirSync(path, { recursive: true });
  git(path, 'init', '-q', '-b', 'main');
  if (origin) git(path, 'remote', 'add', 'origin', origin);
}

type Exec = { file: string; args: string[]; opts: ExecOptions };
const execs: Exec[] = [];
let hostState: 'connected' | 'down' | 'slow' = 'connected';

/** The host's runtime: records each run, runs it here under the scratch home. */
const hostRuntime: HostRuntime = {
  ...localRuntime,
  remote: { hostId: 'build-box', label: () => 'build-box' },
  exec: async (file, args, opts = {}) => {
    execs.push({ file, args, opts });
    if (hostState === 'down') {
      throw Object.assign(new Error('Host is unreachable'), { code: 'EHOSTDOWN' });
    }
    if (hostState === 'slow') throw new Error(opts.timeoutMessage ?? 'timed out');
    return localRuntime.exec(file, args, { ...opts, env: { ...process.env, HOME: home } });
  },
};

let projectRoots: string[] = [];

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'double0-origins-'));
  home = join(scratch, 'home');
  mkdirSync(home);
  registerProjectsOriginsIpc(
    {
      host: (hostId) =>
        hostId === 'build-box'
          ? { runtime: hostRuntime, home, label: 'build-box' }
          : { error: 'Unknown host', code: 'EINVAL' },
      hostProjectRoots: () => projectRoots,
    },
    testIpc,
  );
});

afterAll(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));

beforeEach(() => {
  execs.length = 0;
  hostState = 'connected';
  projectRoots = [];
});

type Origins = {
  origins: {
    path: string;
    root: string | null;
    branch: string | null;
    origin: string | null;
    children: { path: string; branch: string | null; origin: string | null }[];
  }[];
};

describe('projects:origins', () => {
  let checkout: string;
  let stacks: string;
  let plain: string;

  beforeAll(() => {
    checkout = join(scratch, 'acme');
    repo(checkout, 'git@github.com:acme/production-pipeline.git');
    mkdirSync(join(checkout, 'src'));
    // A folder-of-repos project: two child checkouts, one without an origin;
    // a dot-folder checkout and node_modules are never children.
    stacks = join(scratch, 'stacks');
    repo(join(stacks, 'api'), 'https://github.com/acme/api.git');
    repo(join(stacks, 'web'), null);
    repo(join(stacks, '.worktree', 'x'), 'https://github.com/acme/x.git');
    repo(join(stacks, 'node_modules', 'dep'), 'https://github.com/acme/dep.git');
    mkdirSync(join(stacks, 'docs'));
    plain = join(scratch, 'plain');
    mkdirSync(plain);
  });

  const expected = (): Origins['origins'] => [
    {
      path: checkout,
      root: expect.stringMatching(/acme$/) as unknown as string,
      branch: 'main',
      origin: 'git@github.com:acme/production-pipeline.git',
      children: [],
    },
    {
      path: join(checkout, 'src'),
      root: expect.stringMatching(/acme$/) as unknown as string,
      branch: 'main',
      origin: 'git@github.com:acme/production-pipeline.git',
      children: [],
    },
    {
      path: stacks,
      root: null,
      branch: null,
      origin: null,
      children: [
        { path: join(stacks, 'api'), branch: 'main', origin: 'https://github.com/acme/api.git' },
        { path: join(stacks, 'web'), branch: 'main', origin: null },
      ],
    },
    { path: plain, root: null, branch: null, origin: null, children: [] },
    { path: join(scratch, 'gone'), root: null, branch: null, origin: null, children: [] },
  ];

  const paths = (): string[] => [
    checkout,
    join(checkout, 'src'),
    stacks,
    plain,
    join(scratch, 'gone'),
  ];

  it('reads every folder of a host in ONE run of a script fed on stdin', async () => {
    const r = await call<Origins>('projects:origins', { hostId: 'build-box', paths: paths() });
    expect(r.origins).toEqual(expected());
    expect(execs).toHaveLength(1);
    const [run] = execs;
    expect(run.file).toBe('sh');
    expect(run.args).toEqual(['-s', '--', ...paths()]);
    expect(run.opts.input).toContain('config --get remote.origin.url');
    expect(run.opts.cwd).toBe(home);
    expect(run.opts.timeoutMs).toBe(ORIGINS_TIMEOUT_MS);
    expect(ORIGINS_TIMEOUT_MS).toBe(10_000);
    // Nothing of this machine's env is sent - the host's own login env runs it.
    expect(run.opts.env).toBeUndefined();
  });

  it('reads the same here with git and the child-repo rules', async () => {
    const r = await call<Origins>('projects:origins', { hostId: null, paths: paths() });
    expect(r.origins).toEqual(expected());
    expect(execs).toHaveLength(0);
  });

  it('says when the host is away or did not answer', async () => {
    hostState = 'down';
    expect(await call('projects:origins', { hostId: 'build-box', paths: [checkout] })).toEqual({
      error: 'build-box is unreachable',
      code: 'EHOSTDOWN',
    });
    hostState = 'slow';
    expect(await call('projects:origins', { hostId: 'build-box', paths: [checkout] })).toEqual({
      error: 'build-box did not answer',
      code: 'ETIMEDOUT',
    });
  });

  it('refuses an untrusted sender, a bad host and option-shaped or relative paths', async () => {
    expect(
      await call('projects:origins', { hostId: null, paths: [checkout] }, foreign),
    ).toMatchObject({ code: 'EACCES' });
    for (const payload of [
      { hostId: '-oProxyCommand=x', paths: [checkout] },
      { hostId: 'build-box', paths: ['-c', 'x'] },
      { hostId: 'build-box', paths: ['relative/acme'] },
      { hostId: 'build-box', paths: [`${checkout}\0x`] },
      { hostId: 'build-box', paths: 'not-a-list' },
      { hostId: 'build-box', paths: Array.from({ length: 201 }, (_, i) => `/p${i}`) },
      { hostId: 'build-box', paths: [42] },
    ]) {
      expect(await call('projects:origins', payload)).toMatchObject({ code: 'EINVAL' });
    }
    expect(await call('projects:origins', { hostId: 'nope', paths: [checkout] })).toMatchObject({
      code: 'EINVAL',
    });
    expect(execs).toHaveLength(0);
  });
});

type Scan = { folders: { path: string; origin: string | null }[]; truncated: boolean };

describe('projects:scanHost', () => {
  it('finds checkouts two levels under the home and the source folders, never deeper', async () => {
    const h = join(scratch, 'scan-home');
    home = h;
    repo(join(h, 'acme'), 'git@github.com:acme/production-pipeline.git'); // ~ level 1
    repo(join(h, 'clients', 'acme-web'), 'https://github.com/acme/web.git'); // ~ level 2
    repo(join(h, 'a', 'b', 'too-deep'), 'https://github.com/acme/deep.git'); // ~ level 3
    repo(join(h, 'src', 'tools'), null); // ~/src level 1 - found once, not twice
    repo(join(h, 'src', 'group', 'service'), 'https://github.com/acme/service.git'); // ~/src level 2
    repo(join(h, 'src', 'group', 'x', 'deeper'), 'https://github.com/acme/no.git'); // ~/src level 3
    // A checkout is not looked into; dot-folders and node_modules are skipped.
    repo(join(h, 'acme', 'vendored'), 'https://github.com/acme/vendored.git');
    repo(join(h, '.cache', 'hidden'), 'https://github.com/acme/hidden.git');
    repo(join(h, 'node_modules', 'pkg'), 'https://github.com/acme/pkg.git');
    // A symlink is not followed (a loop, or someone else's tree).
    symlinkSync(join(h, 'clients'), join(h, 'linked'));

    const r = await call<Scan>('projects:scanHost', { hostId: 'build-box' });
    expect(r.truncated).toBe(false);
    expect(r.folders.map((f) => f.path).sort()).toEqual(
      [
        join(h, 'acme'),
        join(h, 'clients', 'acme-web'),
        join(h, 'src', 'tools'),
        join(h, 'src', 'group', 'service'),
      ].sort(),
    );
    expect(r.folders.find((f) => f.path === join(h, 'acme'))?.origin).toBe(
      'git@github.com:acme/production-pipeline.git',
    );
    const [run] = execs;
    expect(run.args).toEqual([
      '-s',
      '--',
      String(SCAN_MAX_FOLDERS),
      '',
      'src',
      'code',
      'projects',
      'dev',
      'work',
      'git',
    ]);
    // The user's bounds: 300 folders, 10 s.
    expect(SCAN_MAX_FOLDERS).toBe(300);
    expect(run.opts.timeoutMs).toBe(SCAN_TIMEOUT_MS);
    expect(SCAN_TIMEOUT_MS).toBe(10_000);
  });

  it('drops a clone already under a project on that host', async () => {
    projectRoots = [join(home, 'src')];
    const r = await call<Scan>('projects:scanHost', { hostId: 'build-box' });
    expect(r.folders.map((f) => f.path)).not.toContain(join(home, 'src', 'tools'));
    expect(r.folders.map((f) => f.path)).toContain(join(home, 'acme'));
  });

  it('stops after 300 folders and says the list is cut', async () => {
    const h = join(scratch, 'big-home');
    home = h;
    for (let i = 0; i < 320; i++)
      mkdirSync(join(h, 'src', `f${String(i).padStart(3, '0')}`), { recursive: true });
    repo(join(h, 'src', 'f319'), null); // past the budget: never reached
    const r = await call<Scan>('projects:scanHost', { hostId: 'build-box' });
    expect(r.truncated).toBe(true);
    expect(r.folders).toEqual([]);
  });

  it('refuses an untrusted sender and a bad host; says when the host is away', async () => {
    expect(await call('projects:scanHost', { hostId: 'build-box' }, foreign)).toMatchObject({
      code: 'EACCES',
    });
    expect(await call('projects:scanHost', { hostId: '-x' })).toMatchObject({ code: 'EINVAL' });
    expect(await call('projects:scanHost', {})).toMatchObject({ code: 'EINVAL' });
    hostState = 'down';
    expect(await call('projects:scanHost', { hostId: 'build-box' })).toMatchObject({
      code: 'EHOSTDOWN',
    });
  });
});
