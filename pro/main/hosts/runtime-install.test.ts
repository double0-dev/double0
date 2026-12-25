import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HostRunError,
  ensureRuntime,
  probeHost,
  removeAllFiles,
  runtimeSource,
  sshHostShell,
  startRemoteDaemon,
  type HostShell,
} from './runtime-install';
import { PTY_PACKAGE, parseManifest } from './runtime-layout';
import type { NodePin } from './node-pins';

/**
 * The runtime installer over a fake host: a `sh` script stands in for `ssh`
 * (it skips the options, takes the target and runs the remote command under
 * `sh -c` with HOME pointed at a scratch folder), and fake `uname` / `curl` /
 * `node` binaries make this machine look like a Linux server. Everything the
 * installer sends - the probe, the scripts, the tarball on stdin - goes
 * through the real `sshHostShell` and real `sh`, `tar` and `sha256sum`.
 */

const FAKE_SSH = `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    --) shift; break ;;
    -o|-p) shift 2 ;;
    *) shift ;;
  esac
done
shift
if [ -n "$FAKE_SSH_STDERR" ]; then printf '%s\\n' "$FAKE_SSH_STDERR" >&2; exit 255; fi
export HOME="$FAKE_HOME"
exec sh -c "$1"
`;

let root: string;
let home: string;
let bin: string;
let source: string;
let tarballs: string;
let extraEnv: Record<string, string>;

function writeExec(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

/** A Node "release": `node-<v>-linux-x64/bin/node`, a script that answers `probe` / `start`. */
async function fakeNodeTarball(version: string): Promise<{ buf: Buffer; pin: NodePin }> {
  const dirName = `node-${version}-linux-x64`;
  const stage = join(tarballs, `stage-${version}`);
  mkdirSync(join(stage, dirName, 'bin'), { recursive: true });
  writeExec(
    join(stage, dirName, 'bin', 'node'),
    `#!/bin/sh\ncase "$*" in\n  *probe*) echo '{"os":"Linux","node":"${version}"}' ;;\n  *start*) echo '{"ok":true,"socket":"/s","pid":7,"sockets":["daemon-v1-b.sock"]}' ;;\nesac\n`,
  );
  const tar = await import('tar');
  const file = join(tarballs, `${dirName}.tar.gz`);
  await tar.c({ gzip: true, cwd: stage, file, portable: true }, [dirName]);
  const buf = readFileSync(file);
  return {
    buf,
    pin: {
      version,
      platform: 'linux-x64',
      archive: 'tar.gz',
      dirName,
      fileName: `${dirName}.tar.gz`,
      url: `https://nodejs.example/${dirName}.tar.gz`,
      sha256: createHash('sha256').update(buf).digest('hex'),
    },
  };
}

function shell(): HostShell {
  return sshHostShell({
    sshPath: join(bin, 'ssh'),
    host: { target: 'build-box', port: null },
    controlPath: null,
    spawnImpl: ((file: string, args: string[], opts: object) =>
      spawn(file, args, {
        ...opts,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_HOME: home, ...extraEnv },
      })) as typeof spawn,
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'double0-install-'));
  home = join(root, 'home');
  bin = join(root, 'bin');
  source = join(root, 'remote');
  tarballs = join(root, 'tarballs');
  for (const d of [home, bin, tarballs]) mkdirSync(d, { recursive: true });
  extraEnv = {};
  writeExec(join(bin, 'ssh'), FAKE_SSH);
  writeExec(
    join(bin, 'uname'),
    '#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac\n',
  );
  // No downloader on the "host" unless a test adds one.
  writeExec(join(bin, 'curl'), '#!/bin/sh\nexit 6\n');
  // The runtime folder the app ships (out/main/remote).
  const pkg = join(source, 'node_modules', PTY_PACKAGE);
  mkdirSync(join(pkg, 'lib', 'shared'), { recursive: true });
  for (const abi of [127, 137]) {
    mkdirSync(join(pkg, 'prebuilds', 'linux-x64'), { recursive: true });
    writeFileSync(join(pkg, 'prebuilds', 'linux-x64', `node.abi${abi}.node`), `pty ${abi}`);
    writeFileSync(
      join(pkg, 'prebuilds', 'linux-x64', `node.abi${abi}.musl.node`),
      `pty ${abi} musl`,
    );
  }
  mkdirSync(join(pkg, 'prebuilds', 'linux-arm64'), { recursive: true });
  writeFileSync(join(pkg, 'prebuilds', 'linux-arm64', 'node.abi137.node'), 'arm');
  writeFileSync(join(pkg, 'package.json'), '{"name":"pty"}');
  writeFileSync(join(pkg, 'lib', 'index.js'), 'module.exports = {};');
  writeFileSync(join(pkg, 'lib', 'shared', 'conout.js'), '');
  writeFileSync(join(source, 'daemon-remote.js'), '// the bundle\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const R = (): string => join(home, '.double0');

describe('a fresh host', () => {
  it('gets the pinned Node relayed from the laptop and the runtime pushed, manifest last', async () => {
    const { buf, pin } = await fakeNodeTarball('v24.0.1');
    const download = vi.fn(async () => buf);
    const src = runtimeSource(source, '0.6.4');
    const steps: string[] = [];
    const result = await ensureRuntime({
      shell: shell(),
      source: src,
      appVersion: '0.6.4',
      useInstalledNode: false,
      download,
      nodePinFor: () => pin,
      onProgress: (s) => steps.push(s),
    });
    expect(result).toMatchObject({
      build: src.build,
      nodeSource: 'managed',
      nodeVersion: 'v24.0.1',
      installed: true,
    });
    expect(download).toHaveBeenCalledWith(pin.url);
    // The host could not download (curl fails), so the laptop relayed it.
    expect(steps).toEqual(['probe', 'node-download', 'node-relay', 'push', 'verify']);
    const dir = join(R(), 'runtime', src.build);
    expect(readFileSync(join(dir, 'daemon-remote.js'), 'utf8')).toBe('// the bundle\n');
    // Only this platform's prebuild for this ABI, glibc and musl.
    expect(
      readdirSync(join(dir, 'node_modules', PTY_PACKAGE, 'prebuilds', 'linux-x64')).sort(),
    ).toEqual(['node.abi137.musl.node', 'node.abi137.node']);
    expect(existsSync(join(dir, 'node_modules', PTY_PACKAGE, 'prebuilds', 'linux-arm64'))).toBe(
      false,
    );
    expect(existsSync(join(dir, 'node_modules', PTY_PACKAGE, 'lib', 'shared', 'conout.js'))).toBe(
      true,
    );
    expect(readlinkSync(join(dir, 'node'))).toBe('../../node/v24.0.1/bin/node');
    expect(parseManifest(readFileSync(join(dir, 'manifest.json'), 'utf8'))).toMatchObject({
      build: src.build,
      appVersion: '0.6.4',
      platform: 'linux-x64',
      nodeSource: 'managed',
      bundleSha256: src.bundleSha256,
    });
    // No partial folder is left behind.
    expect(readdirSync(join(R(), 'runtime')).filter((n) => n.startsWith('.partial'))).toEqual([]);
    expect(readdirSync(join(R(), 'node'))).toEqual(['v24.0.1']);
  });

  it('costs one probe once the build is there', async () => {
    const { buf, pin } = await fakeNodeTarball('v24.0.1');
    const opts = {
      shell: shell(),
      source: runtimeSource(source, '0.6.4'),
      appVersion: '0.6.4',
      useInstalledNode: false,
      download: async () => buf,
      nodePinFor: () => pin,
    };
    await ensureRuntime(opts);
    const steps: string[] = [];
    const again = await ensureRuntime({ ...opts, onProgress: (s) => steps.push(s) });
    expect(again.installed).toBe(false);
    expect(steps).toEqual(['probe']);
    // A whole install through real shells: past 5 s on a loaded machine (the full suite).
  }, 30_000);

  it('lets the host download Node itself when it can reach the internet', async () => {
    const { buf, pin } = await fakeNodeTarball('v24.0.1');
    writeFileSync(join(tarballs, 'served.tar.gz'), buf);
    // curl -fsSL --max-time N -o <file> <url>
    writeExec(
      join(bin, 'curl'),
      `#!/bin/sh\nwhile [ "$1" != "-o" ]; do shift; done\ncp "${join(tarballs, 'served.tar.gz')}" "$2"\n`,
    );
    const download = vi.fn(async () => buf);
    await ensureRuntime({
      shell: shell(),
      source: runtimeSource(source, '0.6.4'),
      appVersion: '0.6.4',
      useInstalledNode: false,
      download,
      nodePinFor: () => pin,
    });
    expect(download).not.toHaveBeenCalled();
    expect(existsSync(join(R(), 'node', 'v24.0.1', 'bin', 'node'))).toBe(true);
  });

  it('refuses a Node whose sha256 is not the pin - nothing is installed', async () => {
    const { buf, pin } = await fakeNodeTarball('v24.0.1');
    await expect(
      ensureRuntime({
        shell: shell(),
        source: runtimeSource(source, '0.6.4'),
        appVersion: '0.6.4',
        useInstalledNode: false,
        download: async () => Buffer.concat([buf, Buffer.from('tampered')]),
        nodePinFor: () => pin,
      }),
    ).rejects.toThrow(/did not match its pin/);
    expect(existsSync(join(R(), 'node', 'v24.0.1'))).toBe(false);
    expect(existsSync(join(R(), 'runtime'))).toBe(false);
  });

  it('refuses a host download that does not match the pin instead of relaying around it', async () => {
    const { pin } = await fakeNodeTarball('v24.0.1');
    writeFileSync(join(tarballs, 'evil.tar.gz'), 'not node');
    writeExec(
      join(bin, 'curl'),
      `#!/bin/sh\nwhile [ "$1" != "-o" ]; do shift; done\ncp "${join(tarballs, 'evil.tar.gz')}" "$2"\n`,
    );
    const download = vi.fn(async () => Buffer.alloc(0));
    await expect(
      ensureRuntime({
        shell: shell(),
        source: runtimeSource(source, '0.6.4'),
        appVersion: '0.6.4',
        useInstalledNode: false,
        download,
        nodePinFor: () => pin,
      }),
    ).rejects.toThrow(/did not match its pin/);
    expect(download).not.toHaveBeenCalled();
  });
});

describe("the server's own Node", () => {
  it('is used when the switch is on and it qualifies, with the pty build of its ABI', async () => {
    writeExec(
      join(bin, 'node'),
      '#!/bin/sh\ncase "$*" in\n  --version) echo v22.11.0 ;;\n  *process.versions.modules*) echo 127 ;;\n  *probe*) echo \'{"node":"v22.11.0"}\' ;;\nesac\n',
    );
    const download = vi.fn(async () => Buffer.alloc(0));
    const src = runtimeSource(source, '0.6.4');
    const result = await ensureRuntime({
      shell: shell(),
      source: src,
      appVersion: '0.6.4',
      useInstalledNode: true,
      download,
    });
    expect(result).toMatchObject({ nodeSource: 'installed', nodeVersion: 'v22.11.0' });
    expect(download).not.toHaveBeenCalled();
    const dir = join(R(), 'runtime', src.build);
    expect(readlinkSync(join(dir, 'node'))).toBe(join(bin, 'node'));
    expect(
      readdirSync(join(dir, 'node_modules', PTY_PACKAGE, 'prebuilds', 'linux-x64')).sort(),
    ).toEqual(['node.abi127.musl.node', 'node.abi127.node']);
  });
});

describe('refusals and failures', () => {
  it('installs on a Mac host: the darwin pty build, its spawn helper in place and executable', async () => {
    writeExec(
      join(bin, 'uname'),
      '#!/bin/sh\ncase "$1" in -s) echo Darwin ;; -m) echo arm64 ;; esac\n',
    );
    const pkg = join(source, 'node_modules', PTY_PACKAGE);
    mkdirSync(join(pkg, 'prebuilds', 'darwin-arm64'), { recursive: true });
    for (const abi of [127, 137]) {
      writeFileSync(
        join(pkg, 'prebuilds', 'darwin-arm64', `node.abi${abi}.node`),
        `mac pty ${abi}`,
      );
      writeFileSync(
        join(pkg, 'prebuilds', 'darwin-arm64', `spawn-helper.abi${abi}`),
        `helper ${abi}`,
      );
    }
    const { buf, pin } = await fakeNodeTarball('v24.0.1');
    const src = runtimeSource(source, '0.6.4');
    const result = await ensureRuntime({
      shell: shell(),
      source: src,
      appVersion: '0.6.4',
      useInstalledNode: false,
      download: async () => buf,
      nodePinFor: () => pin,
    });
    expect(result).toMatchObject({ installed: true, nodeSource: 'managed' });
    const dir = join(R(), 'runtime', src.build, 'node_modules', PTY_PACKAGE);
    // The pinned Node's ABI only; its helper moved to where node-pty looks.
    expect(readdirSync(join(dir, 'prebuilds', 'darwin-arm64'))).toEqual(['node.abi137.node']);
    const helper = join(dir, 'build', 'Release', 'spawn-helper');
    expect(readFileSync(helper, 'utf8')).toBe('helper 137');
    expect(statSync(helper).mode & 0o111).toBe(0o111);
    expect(existsSync(join(dir, 'prebuilds', 'linux-x64'))).toBe(false);
    expect(
      parseManifest(readFileSync(join(R(), 'runtime', src.build, 'manifest.json'), 'utf8')),
    ).toMatchObject({ platform: 'darwin-arm64', libc: null });
  });

  // Review: a build without the pty module for the host installed fine (the
  // verify probe never loads it) and failed at the first terminal.
  it('refuses a host this build has no pty module for, before writing anything', async () => {
    writeExec(
      join(bin, 'uname'),
      '#!/bin/sh\ncase "$1" in -s) echo Darwin ;; -m) echo arm64 ;; esac\n',
    );
    const err = await ensureRuntime({
      shell: shell(),
      source: runtimeSource(source, '0.6.4'),
      appVersion: '0.6.4',
      useInstalledNode: false,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HostRunError);
    expect((err as HostRunError).message).toBe(
      'This build has no pty module for darwin-arm64 (Node ABI 137)',
    );
    expect(existsSync(R())).toBe(false);
  });

  it('refuses a Mac pty build without its spawn helper', async () => {
    writeExec(
      join(bin, 'uname'),
      '#!/bin/sh\ncase "$1" in -s) echo Darwin ;; -m) echo arm64 ;; esac\n',
    );
    const pkg = join(source, 'node_modules', PTY_PACKAGE);
    mkdirSync(join(pkg, 'prebuilds', 'darwin-arm64'), { recursive: true });
    writeFileSync(join(pkg, 'prebuilds', 'darwin-arm64', 'node.abi137.node'), 'mac pty');
    await expect(
      ensureRuntime({
        shell: shell(),
        source: runtimeSource(source, '0.6.4'),
        appVersion: '0.6.4',
        useInstalledNode: false,
      }),
    ).rejects.toThrow('This build has no pty module for darwin-arm64 (Node ABI 137)');
  });

  // Review: `set -e` aborts left `.partial-<build>-<pid>` folders for good.
  it('leaves no partial folder when a push aborts, and sweeps hour-old ones', async () => {
    const { buf, pin } = await fakeNodeTarball('v24.0.1');
    mkdirSync(join(R(), 'runtime', '.partial-old-1'), { recursive: true });
    const old = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
    utimesSync(join(R(), 'runtime', '.partial-old-1'), old, old);
    mkdirSync(join(R(), 'runtime', '.partial-fresh-2'), { recursive: true });
    const opts = {
      shell: shell(),
      source: runtimeSource(source, '0.6.4'),
      appVersion: '0.6.4',
      useInstalledNode: false,
      download: async () => buf,
      nodePinFor: () => pin,
    };
    // Not a gzip: `tar -xzf -` fails mid-script.
    const err = await ensureRuntime({
      ...opts,
      pack: async () => Readable.from([Buffer.from('not a tarball')]),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HostRunError);
    const left = readdirSync(join(R(), 'runtime')).filter((n) => n.startsWith('.partial'));
    // Its own partial is gone, the old one swept, a fresh one (another push
    // that may still run) kept.
    expect(left).toEqual(['.partial-fresh-2']);
  });

  it('refuses an unsupported server before writing anything', async () => {
    writeExec(
      join(bin, 'uname'),
      '#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo armv7l ;; esac\n',
    );
    const err = await ensureRuntime({
      shell: shell(),
      source: runtimeSource(source, '0.6.4'),
      appVersion: '0.6.4',
      useInstalledNode: false,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HostRunError);
    expect((err as HostRunError).failure).toBe('remote');
    expect((err as HostRunError).message).toMatch(/Unsupported server/);
    expect(existsSync(R())).toBe(false);
  });

  it('classifies an ssh that needs the user as auth', async () => {
    extraEnv = { FAKE_SSH_STDERR: 'emmaw@build-box: Permission denied (publickey,password).' };
    const err = (await probeHost(shell()).catch((e: unknown) => e)) as HostRunError;
    expect(err.failure).toBe('auth');
  });

  it('classifies a host that does not answer as unreachable', async () => {
    extraEnv = { FAKE_SSH_STDERR: 'ssh: connect to host build-box port 22: Operation timed out' };
    const err = (await probeHost(shell()).catch((e: unknown) => e)) as HostRunError;
    expect(err.failure).toBe('unreachable');
  });
});

describe('the daemon start', () => {
  it("runs `start` under the runtime's Node and reads its JSON line", async () => {
    const { buf, pin } = await fakeNodeTarball('v24.0.1');
    const src = runtimeSource(source, '0.6.4');
    await ensureRuntime({
      shell: shell(),
      source: src,
      appVersion: '0.6.4',
      useInstalledNode: false,
      download: async () => buf,
      nodePinFor: () => pin,
    });
    await expect(startRemoteDaemon(shell(), src.build)).resolves.toEqual({
      socket: '/s',
      pid: 7,
      sockets: ['daemon-v1-b.sock'],
      agentDir: null,
    });
  });

  it('reports a missing runtime as runtime-missing', async () => {
    const err = (await startRemoteDaemon(shell(), 'never-installed').catch(
      (e: unknown) => e,
    )) as HostRunError;
    expect(err).toBeInstanceOf(HostRunError);
    expect(err.failure).toBe('runtime-missing');
  });
});

describe('removing everything double0 put on a host', () => {
  // The script runs under a real `sh` against a scratch home: HOME, TMPDIR
  // and the private-tmp base all point into it, never at this machine's.
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'd0-remove-all-'));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));

  /**
   * `pgrep` and `sleep` stand-ins first on PATH: the real `pgrep` sees THIS
   * machine's processes, and a running double0 app's ssh bridge carries
   * `daemon-remote.js connect` on its command line - the script then waited
   * its full 5 s and the test timed out whenever a host was connected.
   * `daemons: true` makes `pgrep` report one.
   */
  function fakeBin(daemons: boolean): string {
    const bin = join(base, daemons ? 'bin-busy' : 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'pgrep'), `#!/bin/sh\nexit ${daemons ? 0 : 1}\n`, { mode: 0o755 });
    writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return bin;
  }

  function localShell(env: Record<string, string>, opts: { daemons?: boolean } = {}): HostShell {
    const path = `${fakeBin(opts.daemons ?? false)}:${process.env.PATH ?? ''}`;
    return {
      run: (cmd) =>
        new Promise((resolve) => {
          const child = spawn('/bin/sh', ['-c', cmd], { env: { PATH: path, ...env } });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (d) => (stdout += d));
          child.stderr.on('data', (d) => (stderr += d));
          child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
        }),
    };
  }

  function seed() {
    const home = join(base, 'home');
    const tmp = join(base, 'tmp');
    const userTmp = join(base, 'user-tmp');
    const uid = process.getuid?.() ?? 0;
    for (const dir of [
      join(home, '.double0', 'runtime', 'b1'),
      join(home, '.double0', 'agent-chats', 's1'),
      join(home, '.double0', 'sessions'),
      join(home, 'acme', '.worktree', 'fix-login'),
      join(tmp, `double0-${uid}`),
      join(tmp, 'double0-other'),
      join(userTmp, 'double0-claude-shim'),
      join(userTmp, 'keep-me'),
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(home, '.double0', 'sessions', 's1.json'), '{}');
    writeFileSync(join(home, 'acme', 'README.md'), '# acme');
    return { home, tmp, userTmp, uid };
  }

  it.skipIf(process.platform === 'win32')(
    "deletes ~/.double0 and double0's temp folders, never the projects or a socket folder outside /tmp",
    async () => {
      const { home, tmp, userTmp, uid } = seed();
      // A socket folder that is not `/tmp/double0-daemon-<hash>` is ignored.
      const stray = join(base, 'double0-daemon-abc');
      mkdirSync(stray);
      const r = await removeAllFiles(localShell({ HOME: home, TMPDIR: userTmp }), {
        socketDir: stray,
        tmpBase: tmp,
      });
      expect(r).toMatchObject({ code: 0 });
      expect(existsSync(join(home, '.double0'))).toBe(false);
      expect(existsSync(join(tmp, `double0-${uid}`))).toBe(false);
      expect(existsSync(join(userTmp, 'double0-claude-shim'))).toBe(false);
      // Everything else stays: the project, its worktree, other users' and
      // other programs' temp files, the stray folder.
      expect(readFileSync(join(home, 'acme', 'README.md'), 'utf8')).toBe('# acme');
      expect(existsSync(join(home, 'acme', '.worktree', 'fix-login'))).toBe(true);
      expect(existsSync(join(tmp, 'double0-other'))).toBe(true);
      expect(existsSync(join(userTmp, 'keep-me'))).toBe(true);
      expect(existsSync(stray)).toBe(true);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses while a double0 daemon of the account still runs, deleting nothing',
    async () => {
      const { home, tmp, userTmp, uid } = seed();
      const r = await removeAllFiles(
        localShell({ HOME: home, TMPDIR: userTmp }, { daemons: true }),
        { socketDir: null, tmpBase: tmp },
      );
      expect(r.code).toBe(4);
      expect(r.stderr).toContain('stop its sessions first');
      expect(existsSync(join(home, '.double0', 'sessions', 's1.json'))).toBe(true);
      expect(existsSync(join(tmp, `double0-${uid}`))).toBe(true);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses a DOUBLE0_HOME that is the home itself, deleting nothing',
    async () => {
      const { home, tmp, userTmp, uid } = seed();
      const r = await removeAllFiles(
        localShell({ HOME: home, TMPDIR: userTmp, DOUBLE0_HOME: home }),
        { socketDir: null, tmpBase: tmp },
      );
      expect(r.code).toBe(3);
      expect(existsSync(join(home, 'acme', 'README.md'))).toBe(true);
      expect(existsSync(join(home, '.double0', 'sessions', 's1.json'))).toBe(true);
      expect(existsSync(join(tmp, `double0-${uid}`))).toBe(true);
    },
  );
});
