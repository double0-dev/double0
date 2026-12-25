import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Readable } from 'node:stream';
import {
  batchArgv,
  classifyStderr,
  appendTail,
  shQuote,
  REMOTE_HOME_EXPR,
  type SshFailure,
  type SshTarget,
} from './ssh-argv';
import {
  BUNDLE_FILE,
  MANIFEST_FILE,
  PROBE_SCRIPT,
  PTY_PACKAGE,
  hostPlatform,
  installBlocker,
  parseProbe,
  ptyPrebuildName,
  remoteBuildId,
  runtimeAbi,
  sha256Hex,
  spawnHelperFile,
  ptyPlatform,
  type HostProbe,
  type RuntimeManifest,
} from './runtime-layout';
import { NODE_VERSION, installedNodeProblem, nodePin, type NodePin } from './node-pins';

/**
 * Puts double0's runtime on a host:
 * probe, Node (the server's own when the host says so, else the pinned one
 * downloaded on the host, else relayed from the laptop), the daemon bundle
 * and the pty package, a manifest written last and one atomic rename, then a
 * verification run. Every step is an ssh run through `HostShell` - the real
 * one runs the user's `ssh`; the test passes a `sh` script standing in for it.
 *
 * Nothing here is ever made executable before its sha256 matched: the Node
 * tarball against the pin (on the host, and again on the laptop for a relay),
 * the bundle against the hash that names its build.
 */
export type RunResult = { code: number | null; stdout: string; stderr: string };

export type HostShell = {
  /** One non-interactive run of `remoteCommand` on the host. */
  run(
    remoteCommand: string,
    opts?: { stdin?: Buffer | string | Readable; timeoutMs?: number },
  ): Promise<RunResult>;
};

/** A failed ssh run, classified (ssh-argv.ts › classifyStderr). */
export class HostRunError extends Error {
  constructor(
    message: string,
    readonly failure: SshFailure,
    readonly stderr: string,
  ) {
    super(message);
  }
}

/** Budget per install step. */
export const STEP_TIMEOUT_MS = 120_000;

/** A `HostShell` over the user's `ssh`. */
export function sshHostShell(opts: {
  sshPath: string;
  host: SshTarget;
  controlPath: string | null;
  spawnImpl?: typeof spawn;
}): HostShell {
  const spawnFn = opts.spawnImpl ?? spawn;
  return {
    run(remoteCommand, runOpts = {}) {
      return new Promise<RunResult>((resolve) => {
        const child = spawnFn(
          opts.sshPath,
          batchArgv(opts.host, remoteCommand, { controlPath: opts.controlPath }),
          {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
          },
        );
        let stdout = '';
        let stderr = '';
        let settled = false;
        const timer = setTimeout(() => {
          stderr = appendTail(stderr, '\ndouble0: timed out\n');
          child.kill('SIGTERM');
        }, runOpts.timeoutMs ?? STEP_TIMEOUT_MS);
        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (c: string) => {
          stdout += c;
        });
        child.stderr?.on('data', (c: string) => {
          stderr = appendTail(stderr, c);
        });
        // A dying ssh closes its stdin under us: EPIPE is its exit, never a throw.
        child.stdin?.on('error', () => undefined);
        const done = (code: number | null): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        };
        child.on('error', (err) => {
          stderr = appendTail(stderr, `${err.message}\n`);
          done(null);
        });
        child.on('close', (code) => done(code));
        const input = runOpts.stdin;
        // Any stream with `pipe` (the `tar` package's are not node Readables).
        if (input && typeof (input as Readable).pipe === 'function') {
          (input as Readable).pipe(child.stdin!);
        } else child.stdin?.end((input as Buffer | string | undefined) ?? '');
      });
    },
  };
}

/** Run, and turn a failure into a classified error. */
async function must(
  shell: HostShell,
  cmd: string,
  what: string,
  opts?: Parameters<HostShell['run']>[1],
): Promise<RunResult> {
  const r = await shell.run(cmd, opts);
  if (r.code !== 0) {
    throw new HostRunError(
      `${what} failed: ${lastLine(r.stderr) || `exit ${r.code}`}`,
      classifyStderr(r.stderr, { exitCode: r.code }),
      r.stderr,
    );
  }
  return r;
}

function lastLine(text: string): string {
  const lines = text
    .trim()
    .split('\n')
    .filter((l) => l.trim().length > 0);
  return lines.length > 0 ? lines[lines.length - 1].trim() : '';
}

/** `sh -c '<script>' sh <args…>` - every value travels quoted, as a positional. */
function shScript(script: string, args: string[] = [], opts: { login?: boolean } = {}): string {
  return ['sh', opts.login ? '-lc' : '-c', shQuote(script), 'sh', ...args.map(shQuote)].join(' ');
}

export async function probeHost(shell: HostShell): Promise<HostProbe> {
  const r = await shell.run('sh -s', { stdin: PROBE_SCRIPT, timeoutMs: 30_000 });
  const probe = r.code === 0 ? parseProbe(r.stdout) : null;
  if (!probe) {
    throw new HostRunError(
      `Could not probe the server: ${lastLine(r.stderr) || `exit ${r.code}`}`,
      classifyStderr(r.stderr, { exitCode: r.code }),
      r.stderr,
    );
  }
  return probe;
}

/** The runtime folder the app ships (`out/main/remote/`), read for a push. */
export type RuntimeSource = {
  dir: string;
  bundleSha256: string;
  build: string;
};

export function runtimeSource(dir: string, appVersion: string): RuntimeSource {
  const bundleSha256 = sha256Hex(readFileSync(join(dir, BUNDLE_FILE)));
  return { dir, bundleSha256, build: remoteBuildId(appVersion, bundleSha256) };
}

/** The files a runtime for `platform` / `abi` carries, relative to the source folder. */
export function runtimeFiles(dir: string, platform: string, abi: number): string[] {
  const pkg = join('node_modules', PTY_PACKAGE);
  const out = [BUNDLE_FILE, join(pkg, 'package.json')];
  const lib = join(dir, pkg, 'lib');
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.js')) out.push(relative(dir, p));
    }
  };
  walk(lib);
  const names = [ptyPrebuildName(abi, 'glibc'), ptyPrebuildName(abi, 'musl')];
  // macOS: node-pty forks through its helper; the push moves it into place.
  if (platform.startsWith('darwin')) names.push(spawnHelperFile(abi));
  for (const name of names) {
    const rel = join(pkg, 'prebuilds', platform, name);
    try {
      statSync(join(dir, rel));
      out.push(rel);
    } catch {
      // Not shipped for this platform / ABI.
    }
  }
  return out.map((p) => p.split('\\').join('/'));
}

/**
 * Why a runtime of these files cannot run terminals on the host, or null:
 * the `pty.node` for the Node ABI (the musl one on a musl host) and, on a
 * Mac, its `spawn-helper` must be among them.
 */
export function missingPty(
  files: string[],
  platform: string,
  abi: number,
  libc: 'glibc' | 'musl' | null,
): string | null {
  const dir = `node_modules/${PTY_PACKAGE}/prebuilds/${platform}/`;
  const want = [dir + ptyPrebuildName(abi, libc === 'musl' ? 'musl' : 'glibc')];
  if (platform.startsWith('darwin')) want.push(dir + spawnHelperFile(abi));
  return want.every((f) => files.includes(f))
    ? null
    : `This build has no pty module for ${platform} (Node ABI ${abi})`;
}

export type InstallProgress = (step: string) => void;

export type InstallOptions = {
  shell: HostShell;
  source: RuntimeSource;
  appVersion: string;
  useInstalledNode: boolean;
  /** Fetch a URL on the laptop (the relay); default global `fetch`. */
  download?: (url: string) => Promise<Buffer>;
  /** Skip the host's own download and relay at once ("the server has no internet"). */
  relayOnly?: boolean;
  /** A gzip'd tar of `files` under `dir` (default: the `tar` package). */
  pack?: (dir: string, files: string[]) => Promise<Readable>;
  onProgress?: InstallProgress;
  now?: () => number;
  /** The pinned tarball for a platform (node-pins.ts); tests pass their own. */
  nodePinFor?: typeof nodePin;
};

export type InstallResult = {
  build: string;
  probe: HostProbe;
  nodeSource: 'managed' | 'installed';
  nodeVersion: string;
  /** False when the runtime was already there. */
  installed: boolean;
};

async function defaultDownload(url: string): Promise<Buffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function defaultPack(dir: string, files: string[]): Promise<Readable> {
  // Loaded on an install, not with main at every launch.
  const tar = await import('tar');
  return tar.c({ gzip: true, cwd: dir, portable: true }, files) as unknown as Readable;
}

/**
 * Make sure the host has this app's runtime: probe, refuse with a reason
 * when the host cannot run it, else install what is missing. Idempotent - a
 * host that has the build (its manifest is there) costs one probe.
 */
export async function ensureRuntime(opts: InstallOptions): Promise<InstallResult> {
  const { shell, source } = opts;
  const step = opts.onProgress ?? (() => undefined);
  step('probe');
  const probe = await probeHost(shell);
  const installedProblem = opts.useInstalledNode
    ? installedNodeProblem(probe.node, probe.nodeAbi)
    : 'off';
  const nodeSource: 'managed' | 'installed' = installedProblem === null ? 'installed' : 'managed';
  const platform = hostPlatform(probe.os, probe.machine);
  const pin = platform
    ? (opts.nodePinFor ?? nodePin)(platform, probe.xz ? 'tar.xz' : 'tar.gz')
    : null;
  const nodeVersion = nodeSource === 'installed' ? probe.node! : (pin?.version ?? NODE_VERSION);
  if (probe.runtimes.includes(source.build)) {
    return { build: source.build, probe, nodeSource, nodeVersion, installed: false };
  }
  const blocker = installBlocker(probe, { managedNode: nodeSource === 'managed' });
  if (blocker || !platform) throw new HostRunError(blocker ?? 'Unsupported server', 'remote', '');

  // The pty module this host will load, refused BEFORE anything is written:
  // the verify step's probe never loads it, so a runtime without it would
  // install fine and fail at the first terminal.
  const abi = runtimeAbi(nodeSource, probe.nodeAbi);
  const ptyPlat = ptyPlatform(platform, nodeSource, probe.nodeArch);
  const files = runtimeFiles(source.dir, ptyPlat, abi);
  const missing = missingPty(files, ptyPlat, abi, probe.libc);
  if (missing) throw new HostRunError(missing, 'remote', '');

  let nodeBin: string;
  if (nodeSource === 'installed') {
    nodeBin = probe.nodePath ?? 'node';
  } else {
    if (!pin) throw new HostRunError(`No Node build for ${platform}`, 'remote', '');
    if (!probe.managedNodes.includes(pin.version)) await installNode(opts, probe, pin, step);
    // Relative, so the runtime folder survives a moved DOUBLE0_HOME.
    nodeBin = `../../node/${pin.version}/bin/node`;
  }

  step('push');
  const tarball = await (opts.pack ?? defaultPack)(source.dir, files);
  const manifest: RuntimeManifest = {
    build: source.build,
    appVersion: opts.appVersion,
    platform,
    libc: probe.libc,
    nodeVersion,
    nodeSource,
    bundleSha256: source.bundleSha256,
    installedAt: (opts.now ?? Date.now)(),
  };
  // Unpacked into a private partial folder, checked, linked, the manifest
  // written LAST, then renamed into place in one step: a reader that sees the
  // folder sees a complete runtime. A second app installing the same build at
  // the same time loses the rename and drops its copy.
  const pushScript = [
    'set -e',
    `R=${REMOTE_HOME_EXPR}`,
    'umask 077',
    'mkdir -p "$R/runtime"',
    'P="$R/runtime/.partial-$1-$$"',
    // Any abort before the final rename leaves no partial folder behind; and
    // partial folders an older push left (a killed ssh, a lost laptop) go
    // once they are an hour old - never a push still running.
    'trap \'rm -rf "$P"\' EXIT',
    'find "$R/runtime" -maxdepth 1 -name ".partial-*" -mmin +60 -exec rm -rf {} + 2>/dev/null || true',
    'rm -rf "$P"; mkdir -p "$P"',
    'tar -xzf - -C "$P"',
    // macOS: the helper node-pty forks through, from where its loader looks
    // (`build/Release/spawn-helper`), executable - the one built with the
    // pushed `pty.node` ($5 names it; empty on Linux).
    `if [ -n "$5" ]; then K="$P/node_modules/${PTY_PACKAGE}"; mkdir -p "$K/build/Release"; mv "$K/prebuilds/$6/$5" "$K/build/Release/spawn-helper"; chmod 755 "$K/build/Release/spawn-helper"; fi`,
    `if command -v sha256sum >/dev/null 2>&1; then S=$(sha256sum "$P/${BUNDLE_FILE}" | cut -d' ' -f1); else S=$(shasum -a 256 "$P/${BUNDLE_FILE}" | cut -d' ' -f1); fi`,
    '[ "$S" = "$2" ] || { echo "double0-remote: the bundle does not match its build" >&2; rm -rf "$P"; exit 4; }',
    `ln -s "$3" "$P/node"`,
    `printf '%s\\n' "$4" > "$P/${MANIFEST_FILE}"`,
    'if [ -e "$R/runtime/$1" ]; then rm -rf "$P"; else mv "$P" "$R/runtime/$1"; fi',
    'trap - EXIT',
  ].join('\n');
  await must(
    shell,
    shScript(pushScript, [
      source.build,
      source.bundleSha256,
      nodeBin,
      JSON.stringify(manifest),
      files.some((f) => f.endsWith(`/${spawnHelperFile(abi)}`)) ? spawnHelperFile(abi) : '',
      ptyPlat,
    ]),
    'Pushing the runtime',
    { stdin: tarball },
  );

  step('verify');
  const verify = await must(
    shell,
    shScript(
      `R=${REMOTE_HOME_EXPR}; exec "$R/runtime/$1/node" "$R/runtime/$1/${BUNDLE_FILE}" probe`,
      [source.build],
    ),
    'Starting the runtime',
    { timeoutMs: 30_000 },
  );
  if (!/"node"\s*:/.test(verify.stdout)) {
    throw new HostRunError('The runtime did not start on the server', 'remote', verify.stderr);
  }
  return { build: source.build, probe, nodeSource, nodeVersion, installed: true };
}

/**
 * The pinned Node into `~/.double0/node/<version>/`: downloaded by the host
 * when it can reach nodejs.org, else relayed from the laptop; verified
 * against the pin on the host either way, extracted, renamed into place.
 */
async function installNode(
  opts: InstallOptions,
  probe: HostProbe,
  pin: NodePin,
  step: InstallProgress,
): Promise<void> {
  const { shell } = opts;
  const sha = probe.sha256 === 'sha256sum' ? 'sha256sum' : 'shasum -a 256';
  const flag = pin.archive === 'tar.xz' ? 'J' : 'z';
  // $1 version, $2 file name, $3 sha256, $4 folder inside the tarball.
  const finish = [
    `S=$(${sha} "$P/$2" | cut -d' ' -f1)`,
    '[ "$S" = "$3" ] || { echo "double0-remote: the Node download does not match its pin" >&2; rm -rf "$P"; exit 4; }',
    `tar -x${flag}f "$P/$2" -C "$P"`,
    '[ -x "$P/$4/bin/node" ] || { echo "double0-remote: the Node archive has no bin/node" >&2; rm -rf "$P"; exit 4; }',
    'if [ -e "$R/node/$1" ]; then rm -rf "$P"; else mv "$P/$4" "$R/node/$1"; rm -rf "$P"; fi',
  ];
  const head = [
    'set -e',
    `R=${REMOTE_HOME_EXPR}`,
    'umask 077',
    'mkdir -p "$R/node"',
    'P="$R/node/.partial-$1"',
  ];
  const args = [pin.version, pin.fileName, pin.sha256, pin.dirName];
  let fetched = false;
  if (!opts.relayOnly && probe.downloader) {
    step('node-download');
    const get =
      probe.downloader === 'curl'
        ? `curl -fsSL --max-time 110 -o "$P/$2" ${shQuote(pin.url)}`
        : `wget -q -T 110 -O "$P/$2" ${shQuote(pin.url)}`;
    const r = await shell.run(
      shScript([...head, 'rm -rf "$P"; mkdir -p "$P"', get, ...finish].join('\n'), args),
    );
    fetched = r.code === 0;
    // A bad hash is not a network problem: never relay around it.
    if (!fetched && /does not match its pin/.test(r.stderr)) {
      throw new HostRunError('The Node download did not match its pin', 'remote', r.stderr);
    }
  }
  if (fetched) return;
  step('node-relay');
  const buf = await (opts.download ?? defaultDownload)(pin.url);
  if (sha256Hex(buf) !== pin.sha256)
    throw new HostRunError('The Node download did not match its pin', 'remote', '');
  await must(
    shell,
    shScript([...head, 'rm -rf "$P"; mkdir -p "$P"', 'cat > "$P/$2"', ...finish].join('\n'), args),
    'Copying Node to the server',
    { stdin: buf },
  );
}

/** Start (or find) the daemon of `build` and list the sockets there (`daemon.js start`). */
export async function startRemoteDaemon(
  shell: HostShell,
  build: string,
): Promise<{ socket: string; pid: number; sockets: string[]; agentDir?: string | null }> {
  const r = await shell.run(
    shScript(
      `R=${REMOTE_HOME_EXPR}; exec "$R/runtime/$1/node" "$R/runtime/$1/${BUNDLE_FILE}" start --build "$1"`,
      [build],
      // A login `sh`, like the bridge's `connect` (ssh-argv.ts › daemonCommand):
      // the daemon this may start - and every shell it spawns - inherits this
      // env, which must be the user's login one, not sshd's minimal one.
      { login: true },
    ),
    { timeoutMs: 30_000 },
  );
  const line = r.stdout
    .split('\n')
    .reverse()
    .find((l) => l.trim().startsWith('{'));
  if (r.code === 0 && line) {
    try {
      const parsed = JSON.parse(line) as {
        socket?: unknown;
        pid?: unknown;
        sockets?: unknown;
        agentDir?: unknown;
      };
      if (typeof parsed.socket === 'string' && Array.isArray(parsed.sockets)) {
        return {
          socket: parsed.socket,
          pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
          sockets: parsed.sockets.filter((s): s is string => typeof s === 'string'),
          // An absolute folder only: it lands in an `-R` argument.
          agentDir:
            typeof parsed.agentDir === 'string' && /^\/[^\0]*$/.test(parsed.agentDir)
              ? parsed.agentDir
              : null,
        };
      }
    } catch {
      // Fall through.
    }
  }
  throw new HostRunError(
    `Starting the daemon failed: ${lastLine(r.stderr) || `exit ${r.code}`}`,
    classifyStderr(r.stderr, { exitCode: r.code }),
    r.stderr,
  );
}

/**
 * Settings › Hosts › Remove runtime: `~/.double0/runtime` and
 * `node` go; the token, the records and the trash stay. The caller has shut
 * the daemon down first.
 */
export function removeRuntimeFiles(shell: HostShell): Promise<RunResult> {
  return shell.run(`sh -c ${shQuote(`R=${REMOTE_HOME_EXPR}; rm -rf "$R/runtime" "$R/node"`)}`, {
    timeoutMs: 60_000,
  });
}

/** The only socket folder outside `~/.double0` a removal may delete (daemon-paths.ts). */
const SOCKET_DIR_RE = /^\/tmp\/double0-daemon-[0-9a-f]+$/;

/**
 * Settings › Hosts › Remove everything: all of `~/.double0` (runtime, Node,
 * token, logs, records, chat logs, session manifests, installed agents and
 * language servers, screenshots, trash), the daemon's socket folder in
 * `/tmp`, the private agent-files folder (`/tmp/double0-<uid>`) and the
 * `double0-*` files in a TMPDIR of the account's own. Project folders are
 * never touched. Refused (exit 4) while any double0 daemon of this account
 * still runs there - another build's draining its terminals, or another
 * computer's; the caller has shut its own daemon down first, so the check
 * waits up to 5 s for it to exit. A `DOUBLE0_HOME` of `/` or the home itself
 * is refused (exit 3).
 */
export function removeAllFiles(
  shell: HostShell,
  opts: { socketDir: string | null; tmpBase?: string },
): Promise<RunResult> {
  const socketDir = opts.socketDir && SOCKET_DIR_RE.test(opts.socketDir) ? opts.socketDir : '';
  const script = [
    `R=${REMOTE_HOME_EXPR}`,
    `case "$R" in ""|/|"$HOME"|"$HOME"/) echo "Refusing to delete $R" >&2; exit 3;; esac`,
    'i=0',
    `while pgrep -u "$(id -u)" -f '[d]aemon-remote[.]js|[d]ouble0-session-daemon' >/dev/null 2>&1; do`,
    '  i=$((i+1))',
    `  if [ "$i" -ge 25 ]; then echo 'A double0 daemon still runs there - stop its sessions first' >&2; exit 4; fi`,
    '  sleep 0.2',
    'done',
    's=0',
    'rm -rf "$R" "$1/double0-$(id -u)" || s=1',
    'if [ -n "$2" ]; then rm -rf "$2" || s=1; fi',
    'T=${TMPDIR:-}',
    'T=${T%/}',
    'case "$T" in ""|/tmp|/private/tmp|/var/tmp|/private/var/tmp) ;; *) rm -rf "$T"/double0-* || s=1;; esac',
    'exit $s',
  ].join('\n');
  return shell.run(
    `sh -c ${shQuote(script)} sh ${shQuote(opts.tmpBase ?? '/tmp')} ${shQuote(socketDir)}`,
    { timeoutMs: 60_000 },
  );
}
