import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DeviceError } from '../device-backend';

/**
 * The iOS helper is compiled on the user's Mac with their own Xcode:
 * the private simulator
 * frameworks move with every Xcode, so a binary built against the selected
 * one follows them, and nothing built on private APIs is shipped or notarized.
 *
 * The sources ship unpacked (`out/main/device/ios-helper`); the binary is
 * cached under `<userData>/device-helper/<xcode build>-<source hash>/`, so a
 * new Xcode or an app update that changes the helper rebuilds it.
 */

export type Exec = (
  file: string,
  args: readonly string[],
  opts: { timeoutMs: number; env?: NodeJS.ProcessEnv; cwd?: string },
) => Promise<{ code: number; stdout: string; stderr: string }>;

export const execAsync: Exec = (file, args, opts) =>
  new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { timeout: opts.timeoutMs, env: opts.env, cwd: opts.cwd, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as { code?: unknown }).code === 'number'
            ? ((error as { code: number }).code as number)
            : error
              ? 1
              : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

export const HELPER_BINARY = 'double0-device-helper';
export const SANDBOX_PROFILE = 'device-helper.sb';
const BUILD_TIMEOUT_MS = 5 * 60_000;
const STALE_CACHE_MS = 30 * 24 * 60 * 60_000;

export type Toolchain = {
  developerDir: string;
  xcodeVersion: string;
  xcodeBuild: string;
};

/**
 * The selected Xcode, or why there is none usable. A full Xcode is needed -
 * SimulatorKit ships inside the Xcode bundle, not with the command line tools.
 */
export async function probeToolchain(
  exec: Exec = execAsync,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ ok: true; toolchain: Toolchain } | { ok: false; reason: string }> {
  if (process.platform !== 'darwin' && !env.DOUBLE0_TEST_TOOLCHAIN)
    return { ok: false, reason: 'iOS simulators need a Mac with Xcode.' };
  let developerDir = env.DEVELOPER_DIR?.trim() || '';
  if (!developerDir) {
    const sel = await exec('/usr/bin/xcode-select', ['-p'], { timeoutMs: 10_000 });
    developerDir = sel.code === 0 ? sel.stdout.trim() : '';
  }
  if (!developerDir) return { ok: false, reason: 'Install Xcode to use iOS simulators.' };
  if (!developerDir.includes('.app/Contents/Developer'))
    return {
      ok: false,
      reason:
        'iOS simulators need the full Xcode, not only the command line tools. Install Xcode, then run "sudo xcode-select -s /Applications/Xcode.app".',
    };
  const ver = await exec('/usr/bin/xcrun', ['xcodebuild', '-version'], {
    timeoutMs: 20_000,
    env: { ...env, DEVELOPER_DIR: developerDir },
  });
  const version = /Xcode\s+(\S+)/.exec(ver.stdout)?.[1];
  const build = /Build version\s+(\S+)/.exec(ver.stdout)?.[1];
  if (ver.code !== 0 || !version || !build)
    return {
      ok: false,
      reason:
        `Xcode did not answer ("xcodebuild -version"). Open Xcode once to finish its setup. ${ver.stderr.trim().split('\n').pop() ?? ''}`.trim(),
    };
  return { ok: true, toolchain: { developerDir, xcodeVersion: version, xcodeBuild: build } };
}

/** A hash over the helper's sources, the build script and the profile (sorted, path + bytes). */
export async function sourceHash(sourceDir: string): Promise<string> {
  const files: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (e.name === 'Tests' || e.name === 'build') continue;
        await walk(join(dir, e.name), r);
      } else if (/\.(swift|m|h|sh|sb)$/.test(e.name)) files.push(r);
    }
  };
  await walk(sourceDir, '');
  files.sort();
  const h = createHash('sha256');
  for (const f of files) {
    h.update(f);
    h.update('\0');
    h.update(await readFile(join(sourceDir, f)));
    h.update('\0');
  }
  return h.digest('hex').slice(0, 12);
}

/** `<root>/<xcode build>-<source hash>` - the folder a helper binary lives in. */
export function cacheFolder(root: string, xcodeBuild: string, hash: string): string {
  return join(root, `${xcodeBuild.replace(/[^A-Za-z0-9.]/g, '_')}-${hash}`);
}

let inFlight: Promise<string> | null = null;

/**
 * The helper binary for the selected Xcode, compiled once into the cache.
 * `onProgress` gets the compiler's last line for the tab's "Preparing" state.
 */
export async function ensureHelper(opts: {
  sourceDir: string;
  cacheRoot: string;
  toolchain: Toolchain;
  exec?: Exec;
  onProgress?: (line: string) => void;
}): Promise<string> {
  const run = async (): Promise<string> => {
    const exec = opts.exec ?? execAsync;
    if (!existsSync(join(opts.sourceDir, 'build.sh')))
      throw new DeviceError(
        'This build ships without the simulator bridge sources.',
        'ENOHELPERSRC',
      );
    const hash = await sourceHash(opts.sourceDir);
    const out = cacheFolder(opts.cacheRoot, opts.toolchain.xcodeBuild, hash);
    const binary = join(out, HELPER_BINARY);
    if (existsSync(binary)) return binary;
    await mkdir(out, { recursive: true, mode: 0o700 });
    opts.onProgress?.('Compiling the simulator bridge with your Xcode');
    const res = await exec('/bin/bash', [join(opts.sourceDir, 'build.sh'), out], {
      timeoutMs: BUILD_TIMEOUT_MS,
      env: { ...process.env, DEVELOPER_DIR: opts.toolchain.developerDir },
      cwd: opts.sourceDir,
    });
    if (res.code !== 0 || !existsSync(binary)) {
      const last =
        `${res.stderr}\n${res.stdout}`
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('/'))
          .filter((l) => /error/i.test(l))
          .pop() ?? res.stderr.trim().split('\n').pop();
      await rm(out, { recursive: true, force: true });
      throw new DeviceError(
        `Compiling the simulator bridge failed: ${last || 'no output'}`,
        'EHELPERBUILD',
      );
    }
    void sweepCache(opts.cacheRoot, out);
    return binary;
  };
  inFlight ??= run().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** Cache folders not used for 30 days go (an Xcode that is gone, an older helper). */
async function sweepCache(root: string, keep: string): Promise<void> {
  try {
    for (const name of await readdir(root)) {
      const dir = join(root, name);
      if (dir === keep) continue;
      const s = await stat(dir).catch(() => null);
      if (s && Date.now() - s.mtimeMs > STALE_CACHE_MS)
        await rm(dir, { recursive: true, force: true });
    }
  } catch {
    // best effort
  }
}

/** Seatbelt matches real paths; `$TMPDIR` is a symlink into /private. */
async function real(p: string): Promise<string> {
  return realpath(p).catch(() => p);
}

/** The Xcode bundle of a developer dir (`…/Xcode.app`). */
export function xcodeAppRoot(developerDir: string): string {
  const i = developerDir.indexOf('/Contents/Developer');
  return i < 0 ? developerDir : developerDir.slice(0, i);
}

/**
 * The helper's argv under its sandbox profile (`sandbox-exec -f`): no IP
 * networking, no reads of the user's files, writes only to simulator state
 * and temp. `DOUBLE0_DEVICE_HELPER_NO_SANDBOX=1` runs it unconfined - a
 * denied rule hangs CoreSimulator instead of failing, so this is the switch
 * that tells a profile problem from a simulator one.
 */
export async function sandboxedCommand(
  binary: string,
  profile: string,
  developerDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ command: string; args: string[]; sandboxed: boolean }> {
  const off = env.DOUBLE0_DEVICE_HELPER_NO_SANDBOX;
  if (off && off !== '0' && off !== 'false') return { command: binary, args: [], sandboxed: false };
  if (!existsSync(profile)) return { command: binary, args: [], sandboxed: false };
  const home = homedir();
  const [bundle, userHome, simHome, simLogs, tmp, xcode] = await Promise.all([
    real(dirname(binary)),
    real(home),
    real(join(home, 'Library', 'Developer', 'CoreSimulator')),
    real(join(home, 'Library', 'Logs', 'CoreSimulator')),
    real(tmpdir()),
    real(xcodeAppRoot(developerDir)),
  ]);
  return {
    command: '/usr/bin/sandbox-exec',
    args: [
      '-f',
      profile,
      '-D',
      `HELPER_BUNDLE=${bundle}`,
      '-D',
      `USER_HOME=${userHome}`,
      '-D',
      `CORESIM_HOME=${simHome}`,
      '-D',
      `CORESIM_LOGS=${simLogs}`,
      '-D',
      `DARWIN_TMP=${tmp}`,
      '-D',
      `XCODE_APP=${xcode}`,
      binary,
    ],
    sandboxed: true,
  };
}
