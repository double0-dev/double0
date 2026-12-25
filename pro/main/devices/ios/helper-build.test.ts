import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cacheFolder,
  ensureHelper,
  HELPER_BINARY,
  probeToolchain,
  sandboxedCommand,
  sourceHash,
  xcodeAppRoot,
  type Exec,
  type Toolchain,
} from './helper-build';

const XCODE_DIR = '/Applications/Xcode.app/Contents/Developer';
const TOOLCHAIN: Toolchain = {
  developerDir: XCODE_DIR,
  xcodeVersion: '26.3',
  xcodeBuild: '17C529',
};
/** Off macOS the probe answers "needs a Mac" unless this is set. */
const TEST_ENV = { DOUBLE0_TEST_TOOLCHAIN: '1' } as NodeJS.ProcessEnv;

type Call = { file: string; args: readonly string[] };

function fakeExec(answer: (c: Call) => { code: number; stdout?: string; stderr?: string }) {
  const calls: Call[] = [];
  const exec: Exec = async (file, args) => {
    calls.push({ file, args });
    const a = answer({ file, args });
    return { code: a.code, stdout: a.stdout ?? '', stderr: a.stderr ?? '' };
  };
  return { exec, calls };
}

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'double0-helper-build-'));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
});

/** A helper source folder with a build script and one Swift file. */
function sourceDir(): string {
  const dir = join(scratch, 'src');
  mkdirSync(join(dir, 'Sources'), { recursive: true });
  writeFileSync(join(dir, 'build.sh'), '#!/bin/bash\nswiftc ...\n');
  writeFileSync(join(dir, 'Sources', 'main.swift'), 'print("hello")\n');
  return dir;
}

describe('probeToolchain', () => {
  it('asks for Xcode when xcode-select names no folder', async () => {
    const { exec } = fakeExec(() => ({ code: 2, stderr: 'xcode-select: error' }));
    expect(await probeToolchain(exec, TEST_ENV)).toEqual({
      ok: false,
      reason: 'Install Xcode to use iOS simulators.',
    });
  });

  it('asks for the full Xcode when only the command line tools are selected', async () => {
    // SimulatorKit ships inside Xcode, never with the command line tools.
    const { exec } = fakeExec(() => ({ code: 0, stdout: '/Library/Developer/CommandLineTools\n' }));
    const r = await probeToolchain(exec, TEST_ENV);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/full Xcode/);
  });

  it('reads the version and build of the selected Xcode', async () => {
    const { exec, calls } = fakeExec((c) =>
      c.file === '/usr/bin/xcode-select'
        ? { code: 0, stdout: `${XCODE_DIR}\n` }
        : { code: 0, stdout: 'Xcode 26.3\nBuild version 17C529\n' },
    );
    expect(await probeToolchain(exec, TEST_ENV)).toEqual({ ok: true, toolchain: TOOLCHAIN });
    expect(calls.map((c) => [c.file, ...c.args])).toEqual([
      ['/usr/bin/xcode-select', '-p'],
      ['/usr/bin/xcrun', 'xcodebuild', '-version'],
    ]);
  });

  it('uses DEVELOPER_DIR without asking xcode-select', async () => {
    const { exec, calls } = fakeExec(() => ({
      code: 0,
      stdout: 'Xcode 26.3\nBuild version 17C529\n',
    }));
    const r = await probeToolchain(exec, { ...TEST_ENV, DEVELOPER_DIR: XCODE_DIR });
    expect(r.ok).toBe(true);
    expect(calls.map((c) => c.file)).toEqual(['/usr/bin/xcrun']);
  });

  it('says Xcode needs its first launch when xcodebuild does not answer', async () => {
    const { exec } = fakeExec((c) =>
      c.file === '/usr/bin/xcode-select'
        ? { code: 0, stdout: XCODE_DIR }
        : { code: 69, stderr: 'You have not agreed to the Xcode license agreements.' },
    );
    const r = await probeToolchain(exec, TEST_ENV);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/Open Xcode once.*license agreements/);
  });

  it('answers "needs a Mac" off macOS without running anything', async () => {
    if (process.platform === 'darwin') return;
    const { exec, calls } = fakeExec(() => ({ code: 0 }));
    expect((await probeToolchain(exec, {})).ok).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe('sourceHash', () => {
  it('changes when a source file changes', async () => {
    const dir = sourceDir();
    const before = await sourceHash(dir);
    expect(before).toMatch(/^[0-9a-f]{12}$/);
    expect(await sourceHash(dir)).toBe(before);
    writeFileSync(join(dir, 'Sources', 'main.swift'), 'print("changed")\n');
    expect(await sourceHash(dir)).not.toBe(before);
  });

  it('ignores the tests and build folders and files that are not sources', async () => {
    // Editing a test must not rebuild every user's helper.
    const dir = sourceDir();
    const before = await sourceHash(dir);
    mkdirSync(join(dir, 'Tests'));
    writeFileSync(join(dir, 'Tests', 'HelperTests.swift'), 'test');
    mkdirSync(join(dir, 'build'));
    writeFileSync(join(dir, 'build', 'leftover.swift'), 'x');
    writeFileSync(join(dir, 'README.md'), 'notes');
    expect(await sourceHash(dir)).toBe(before);
  });

  it('changes when a file is renamed', async () => {
    const dir = sourceDir();
    const before = await sourceHash(dir);
    rmSync(join(dir, 'Sources', 'main.swift'));
    writeFileSync(join(dir, 'Sources', 'entry.swift'), 'print("hello")\n');
    expect(await sourceHash(dir)).not.toBe(before);
  });
});

describe('cacheFolder', () => {
  it('names the folder by the Xcode build and the source hash', () => {
    expect(cacheFolder('/cache', '17C529', 'abc123')).toBe(join('/cache', '17C529-abc123'));
  });

  it('keeps a build string from leaving the cache root', () => {
    expect(cacheFolder('/cache', '../../x y', 'h')).toBe(join('/cache', '.._.._x_y-h'));
  });
});

describe('xcodeAppRoot', () => {
  it('cuts a developer folder back to the app bundle', () => {
    expect(xcodeAppRoot(XCODE_DIR)).toBe('/Applications/Xcode.app');
    expect(xcodeAppRoot('/opt/xcode')).toBe('/opt/xcode');
  });
});

describe('ensureHelper', () => {
  it('says the sources are missing when the build ships without them', async () => {
    const { exec, calls } = fakeExec(() => ({ code: 0 }));
    await expect(
      ensureHelper({
        sourceDir: join(scratch, 'nothing'),
        cacheRoot: join(scratch, 'cache'),
        toolchain: TOOLCHAIN,
        exec,
      }),
    ).rejects.toMatchObject({ code: 'ENOHELPERSRC' });
    expect(calls).toEqual([]);
  });

  it('compiles once into the cache folder and reuses the binary after', async () => {
    const src = sourceDir();
    const cacheRoot = join(scratch, 'cache');
    const progress = vi.fn();
    const { exec, calls } = fakeExec((c) => {
      // build.sh <out>: a successful build leaves the binary in <out>.
      writeFileSync(join(c.args[1], HELPER_BINARY), 'binary');
      return { code: 0 };
    });
    const binary = await ensureHelper({
      sourceDir: src,
      cacheRoot,
      toolchain: TOOLCHAIN,
      exec,
      onProgress: progress,
    });
    const folder = cacheFolder(cacheRoot, TOOLCHAIN.xcodeBuild, await sourceHash(src));
    expect(binary).toBe(join(folder, HELPER_BINARY));
    expect(calls).toEqual([{ file: '/bin/bash', args: [join(src, 'build.sh'), folder] }]);
    expect(progress).toHaveBeenCalledTimes(1);

    // A cache hit runs no build.
    const again = await ensureHelper({ sourceDir: src, cacheRoot, toolchain: TOOLCHAIN, exec });
    expect(again).toBe(binary);
    expect(calls).toHaveLength(1);
  });

  it('builds with the selected Xcode as DEVELOPER_DIR, from the source folder', async () => {
    const src = sourceDir();
    let seen: { env?: NodeJS.ProcessEnv; cwd?: string } = {};
    const exec: Exec = async (_file, args, opts) => {
      seen = opts;
      writeFileSync(join(args[1], HELPER_BINARY), 'binary');
      return { code: 0, stdout: '', stderr: '' };
    };
    await ensureHelper({
      sourceDir: src,
      cacheRoot: join(scratch, 'c'),
      toolchain: TOOLCHAIN,
      exec,
    });
    expect(seen.env?.DEVELOPER_DIR).toBe(XCODE_DIR);
    expect(seen.cwd).toBe(src);
  });

  it('reports the compiler error line and removes the half-built folder', async () => {
    const src = sourceDir();
    const cacheRoot = join(scratch, 'cache');
    const { exec } = fakeExec(() => ({
      code: 1,
      stdout: 'Compiling Sources/main.swift\n',
      stderr: [
        '/private/src/Sources/main.swift:3:5: error: cannot find SimDevice in scope',
        'Sources/main.swift:3:5: error: cannot find SimDevice in scope',
        'note: some note',
      ].join('\n'),
    }));
    const err = await ensureHelper({ sourceDir: src, cacheRoot, toolchain: TOOLCHAIN, exec }).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({
      code: 'EHELPERBUILD',
      // The line naming a path from the root is skipped: it carries the user's folders.
      message:
        'Compiling the simulator bridge failed: Sources/main.swift:3:5: error: cannot find SimDevice in scope',
    });
    const folder = cacheFolder(cacheRoot, TOOLCHAIN.xcodeBuild, await sourceHash(src));
    expect(existsSync(folder)).toBe(false);
  });

  it('fails a build that exits 0 but leaves no binary', async () => {
    const src = sourceDir();
    const { exec } = fakeExec(() => ({ code: 0, stderr: 'nothing to do' }));
    await expect(
      ensureHelper({ sourceDir: src, cacheRoot: join(scratch, 'c'), toolchain: TOOLCHAIN, exec }),
    ).rejects.toMatchObject({ code: 'EHELPERBUILD', message: /nothing to do/ });
  });

  it('shares one build between callers that ask at the same time', async () => {
    const src = sourceDir();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let builds = 0;
    const exec: Exec = async (_file, args) => {
      builds++;
      await gate;
      writeFileSync(join(args[1], HELPER_BINARY), 'binary');
      return { code: 0, stdout: '', stderr: '' };
    };
    const opts = { sourceDir: src, cacheRoot: join(scratch, 'c'), toolchain: TOOLCHAIN, exec };
    const a = ensureHelper(opts);
    const b = ensureHelper(opts);
    release();
    expect(await a).toBe(await b);
    expect(builds).toBe(1);
  });
});

describe('sandboxedCommand', () => {
  it('runs unconfined when the switch is on', async () => {
    const profile = join(scratch, 'device-helper.sb');
    writeFileSync(profile, '(version 1)');
    expect(
      await sandboxedCommand('/bin/helper', profile, XCODE_DIR, {
        DOUBLE0_DEVICE_HELPER_NO_SANDBOX: '1',
      }),
    ).toEqual({ command: '/bin/helper', args: [], sandboxed: false });
  });

  it("reads '0' and 'false' as the switch off", async () => {
    const profile = join(scratch, 'device-helper.sb');
    writeFileSync(profile, '(version 1)');
    for (const off of ['0', 'false']) {
      const r = await sandboxedCommand('/bin/helper', profile, XCODE_DIR, {
        DOUBLE0_DEVICE_HELPER_NO_SANDBOX: off,
      });
      expect(r.sandboxed).toBe(true);
    }
  });

  it('runs unconfined when the profile is missing', async () => {
    expect(await sandboxedCommand('/bin/helper', join(scratch, 'none.sb'), XCODE_DIR, {})).toEqual({
      command: '/bin/helper',
      args: [],
      sandboxed: false,
    });
  });

  it('runs the helper under sandbox-exec with the six profile parameters', async () => {
    const profile = join(scratch, 'device-helper.sb');
    writeFileSync(profile, '(version 1)');
    const binary = join(scratch, 'bin', HELPER_BINARY);
    const r = await sandboxedCommand(binary, profile, XCODE_DIR, {});
    expect(r.command).toBe('/usr/bin/sandbox-exec');
    expect(r.sandboxed).toBe(true);
    expect(r.args.slice(0, 2)).toEqual(['-f', profile]);
    expect(r.args.at(-1)).toBe(binary);
    const params = r.args
      .slice(2, -1)
      .filter((_, i) => i % 2 === 1)
      .map((p) => p.split('=')[0]);
    expect(r.args.slice(2, -1).filter((a) => a === '-D')).toHaveLength(6);
    expect(params).toEqual([
      'HELPER_BUNDLE',
      'USER_HOME',
      'CORESIM_HOME',
      'CORESIM_LOGS',
      'DARWIN_TMP',
      'XCODE_APP',
    ]);
    const value = (name: string) =>
      r.args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
    // A folder that does not exist keeps its path; Seatbelt matches it as written.
    expect(value('HELPER_BUNDLE')).toBe(join(scratch, 'bin'));
    expect(value('XCODE_APP')).toBe('/Applications/Xcode.app');
  });
});
