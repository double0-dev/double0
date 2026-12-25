import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PROBE_SCRIPT,
  RUNTIME_SWEEP_AGE_MS,
  OFFERED_PLATFORMS,
  hostPlatform,
  spawnHelperFile,
  ptyPlatform,
  installBlocker,
  parseManifest,
  parseProbe,
  ptyPrebuildName,
  remoteBuildId,
  remoteLayout,
  runtimeSweep,
  type HostProbe,
} from './runtime-layout';

const probe = (over: Partial<HostProbe> = {}): HostProbe => ({
  os: 'Linux',
  machine: 'x86_64',
  libc: 'glibc',
  glibcVersion: '2.35',
  home: '/home/emmaw',
  shell: '/bin/bash',
  noexecHome: false,
  node: null,
  nodeAbi: null,
  nodePath: null,
  nodeArch: null,
  managedNodes: [],
  tar: true,
  xz: true,
  gzip: true,
  downloader: 'curl',
  sha256: 'sha256sum',
  runtimes: [],
  ...over,
});

describe('the remote build id', () => {
  it('is the version and the bundle hash - never an mtime', () => {
    expect(remoteBuildId('0.6.4', 'abcdef1234567890ffff')).toBe('0.6.4-abcdef123456');
  });

  it('changes only when the bundle does, and fits a socket name', () => {
    const a = remoteBuildId('0.6.4', 'a'.repeat(64));
    expect(remoteBuildId('0.6.4', 'a'.repeat(64))).toBe(a);
    expect(remoteBuildId('0.6.4', 'b'.repeat(64))).not.toBe(a);
    expect(
      remoteBuildId('1.2.3-beta.with.a.very.long.prerelease.tag', 'c'.repeat(64)).length,
    ).toBeLessThanOrEqual(40);
    expect(remoteBuildId('0.6.4/../x', 'd'.repeat(64))).toMatch(/^[A-Za-z0-9._-]+$/);
  });
});

describe('the layout', () => {
  it('lays ~/.double0 out in its folders', () => {
    const l = remoteLayout('/home/emmaw/.double0', posix.join);
    expect(l.runtimeDir('0.6.4-abc')).toBe('/home/emmaw/.double0/runtime/0.6.4-abc');
    expect(l.bundlePath('0.6.4-abc')).toBe(
      '/home/emmaw/.double0/runtime/0.6.4-abc/daemon-remote.js',
    );
    expect(l.nodeLink('0.6.4-abc')).toBe('/home/emmaw/.double0/runtime/0.6.4-abc/node');
    expect(l.nodeDir('v24.22.2')).toBe('/home/emmaw/.double0/node/v24.22.2');
    expect(l.tokenPath).toBe('/home/emmaw/.double0/daemon/token');
    expect(l.socketPath(1, '0.6.4-abc')).toBe(
      '/home/emmaw/.double0/daemon/daemon-v1-0.6.4-abc.sock',
    );
    expect(l.usageCaptures).toBe('/home/emmaw/.double0/agent-usage/captures');
  });

  it('moves the sockets to /tmp for a home too long for a socket path, as the daemon does', () => {
    const long = `/home/${'emmaw-with-a-very-long-account-name'.repeat(2)}/.double0`;
    const l = remoteLayout(long, posix.join);
    expect(l.socketDir).toMatch(/^\/tmp\/double0-daemon-[0-9a-f]{12}$/);
    expect(l.socketPath(1, 'b')).toBe(`${l.socketDir}/daemon-v1-b.sock`);
    // The token and the logs stay home.
    expect(l.tokenPath).toBe(`${long}/daemon/token`);
  });

  it('names the pty prebuild per ABI and libc as the package does', () => {
    expect(ptyPrebuildName(137, 'glibc')).toBe('node.abi137.node');
    expect(ptyPrebuildName(127, 'musl')).toBe('node.abi127.musl.node');
  });

  it('round-trips a manifest and refuses a broken one', () => {
    const m = {
      build: 'b',
      appVersion: '0.6.4',
      platform: 'linux-x64',
      libc: 'glibc',
      nodeVersion: 'v24.22.2',
      nodeSource: 'managed',
      bundleSha256: 'f'.repeat(64),
      installedAt: 1,
    };
    expect(parseManifest(JSON.stringify(m))).toEqual(m);
    expect(parseManifest('{')).toBeNull();
    expect(parseManifest(JSON.stringify({ ...m, platform: 'win32-x64' }))).toBeNull();
  });
});

describe('the probe', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('runs under a real sh and prints one JSON line the parser reads', () => {
    dir = mkdtempSync(join(tmpdir(), 'double0-probe-'));
    mkdirSync(join(dir, '.double0', 'runtime', '0.6.4-abc'), { recursive: true });
    writeFileSync(join(dir, '.double0', 'runtime', '0.6.4-abc', 'manifest.json'), '{}');
    mkdirSync(join(dir, '.double0', 'runtime', 'half-done'), { recursive: true });
    const out = execFileSync('sh', ['-s'], {
      input: PROBE_SCRIPT,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: dir, SHELL: '/bin/sh' },
    });
    const p = parseProbe(`Welcome to build-box\n${out}`)!;
    expect(p).not.toBeNull();
    expect(p.home).toBe(dir);
    expect(p.shell).toBe('/bin/sh');
    expect(p.tar).toBe(true);
    // Only a runtime with a manifest counts as installed.
    expect(p.runtimes).toEqual(['0.6.4-abc']);
    expect(['sha256sum', 'shasum']).toContain(p.sha256);
    // Node's own arch, read off the node on PATH (this machine has one).
    expect(p.nodeArch).toBe(
      process.arch === 'arm64' || process.arch === 'x64' ? process.arch : null,
    );
  });

  it('escapes a home with quotes and backslashes into valid JSON', () => {
    dir = mkdtempSync(join(tmpdir(), 'double0-probe-'));
    const odd = join(dir, 'a"b\\c');
    mkdirSync(odd);
    const out = execFileSync('sh', ['-s'], {
      input: PROBE_SCRIPT,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: odd },
    });
    expect(parseProbe(out)?.home).toBe(odd);
  });

  it('reads nothing out of noise', () => {
    expect(parseProbe('motd\nno json here\n')).toBeNull();
  });
});

describe('what may be installed where', () => {
  it('maps uname to the pin platforms', () => {
    expect(hostPlatform('Linux', 'x86_64')).toBe('linux-x64');
    expect(hostPlatform('Linux', 'aarch64')).toBe('linux-arm64');
    expect(hostPlatform('Darwin', 'arm64')).toBe('darwin-arm64');
    expect(hostPlatform('Linux', 'armv7l')).toBeNull();
    expect(hostPlatform('MINGW64_NT-10.0', 'x86_64')).toBeNull();
  });

  it('installs on a plain glibc Linux', () => {
    expect(installBlocker(probe(), { managedNode: true })).toBeNull();
  });

  it('refuses with a reason the Settings row can show', () => {
    expect(installBlocker(probe({ os: 'MINGW64_NT-10.0' }), { managedNode: true })).toMatch(
      /Windows/,
    );
    expect(installBlocker(probe({ machine: 'armv7l' }), { managedNode: true })).toMatch(
      /Unsupported/,
    );
    expect(
      installBlocker(probe({ os: 'FreeBSD', machine: 'amd64' }), { managedNode: true }),
    ).toMatch(/Unsupported/);
    expect(installBlocker(probe({ tar: false }), { managedNode: true })).toMatch(/tar/);
    // The push is `tar -xzf -`, and the Node fallback without xz is a .tar.gz.
    expect(installBlocker(probe({ gzip: false }), { managedNode: true })).toMatch(/gzip/);
    expect(installBlocker(probe({ sha256: null }), { managedNode: true })).toMatch(/sha256sum/);
    expect(installBlocker(probe({ noexecHome: true }), { managedNode: true })).toMatch(
      /DOUBLE0_HOME/,
    );
    expect(installBlocker(probe({ glibcVersion: '2.27' }), { managedNode: true })).toMatch(/2\.28/);
    expect(
      installBlocker(probe({ libc: 'musl', glibcVersion: null }), { managedNode: true }),
    ).toMatch(/own Node/);
  });

  it('accepts a stock Mac: no libc to check, shasum and curl, no xz', () => {
    // What the probe prints on macOS: no ldd / getconf libc, no findmnt,
    // BSD tar with gzip, shasum (no sha256sum), curl.
    const mac = probe({
      os: 'Darwin',
      machine: 'arm64',
      libc: null,
      glibcVersion: null,
      xz: false,
      sha256: 'shasum',
      downloader: 'curl',
      shell: '/bin/zsh',
    });
    expect(installBlocker(mac, { managedNode: true })).toBeNull();
    expect(installBlocker({ ...mac, machine: 'x86_64' }, { managedNode: true })).toBeNull();
    expect(hostPlatform('Darwin', 'arm64')).toBe('darwin-arm64');
    expect(hostPlatform('Darwin', 'x86_64')).toBe('darwin-x64');
    expect(OFFERED_PLATFORMS).toEqual(['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']);
  });

  it("takes the pty build of the server's own Node by ITS arch (x64 under Rosetta)", () => {
    expect(ptyPlatform('darwin-arm64', 'installed', 'x64')).toBe('darwin-x64');
    expect(ptyPlatform('darwin-arm64', 'managed', 'x64')).toBe('darwin-arm64');
    expect(ptyPlatform('linux-x64', 'installed', null)).toBe('linux-x64');
  });

  it('names the macOS spawn helper per ABI', () => {
    expect(spawnHelperFile(137)).toBe('spawn-helper.abi137');
  });

  it("skips the glibc floor and musl refusal for the server's own Node", () => {
    expect(installBlocker(probe({ glibcVersion: '2.17' }), { managedNode: false })).toBeNull();
    expect(installBlocker(probe({ libc: 'musl' }), { managedNode: false })).toBeNull();
  });
});

describe('the sweep', () => {
  const now = 10 * RUNTIME_SWEEP_AGE_MS;
  const old = now - RUNTIME_SWEEP_AGE_MS - 1;
  const fresh = now - 1000;

  it('removes old runtimes with no socket, never the current build', () => {
    const r = runtimeSweep({
      runtimes: [
        { build: 'cur', manifestMtimeMs: old, nodeVersion: 'v24.22.2' },
        { build: 'old-live', manifestMtimeMs: old, nodeVersion: 'v22.0.0' },
        { build: 'old-dead', manifestMtimeMs: old, nodeVersion: 'v20.0.0' },
        { build: 'new-dead', manifestMtimeMs: fresh, nodeVersion: 'v24.22.2' },
        { build: 'half', manifestMtimeMs: null, nodeVersion: null },
      ],
      socketBuilds: ['old-live'],
      nodeVersions: [
        { version: 'v24.22.2', mtimeMs: old },
        { version: 'v22.0.0', mtimeMs: old },
        { version: 'v20.0.0', mtimeMs: old },
        { version: 'v18.0.0', mtimeMs: fresh },
      ],
      currentBuild: 'cur',
      now,
    });
    expect(r.runtimes.sort()).toEqual(['half', 'old-dead']);
    // v20 was only named by the runtime that goes; v18 is too recent to judge.
    expect(r.nodeVersions).toEqual(['v20.0.0']);
  });
});
