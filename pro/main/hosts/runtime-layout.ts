import { createHash } from 'node:crypto';
import { daemonLayout, sanitizeBuildId } from '../../../src/main/daemon/daemon-paths';
import { NODE_ABI, type NodePlatform, isNodePlatform } from './node-pins';

/**
 * What double0 keeps on a host.
 * Pure - the folder grammar both ends follow, with the home folder passed in:
 * main uses it to name what it pushes, the remote daemon (`daemon.js start`)
 * to find its token, sockets and the runtimes to sweep.
 *
 *   ~/.double0/                    (DOUBLE0_HOME overrides; 0700)
 *     runtime/<build>/             daemon-remote.js, node_modules/<pty pkg>,
 *                                  node (a link to the managed or installed
 *                                  Node), manifest.json
 *     node/<version>/              the managed Node, one per version
 *     daemon/                      token (0600), the sockets, the logs
 *     claude-sessions/ codex-sessions/ agent-usage/captures/
 */
export const REMOTE_DIR_NAME = '.double0';
export const BUNDLE_FILE = 'daemon-remote.js';
export const MANIFEST_FILE = 'manifest.json';
/** The pty package's name - the bundle imports it from `node_modules/` beside itself. */
export const PTY_PACKAGE = '@homebridge/node-pty-prebuilt-multiarch';

export function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * The remote build id: the app version and a hash of the
 * daemon bundle - never the dev entry's mtime, so a rebuild pushes a new
 * runtime only when the bundle actually changed. Fits the socket name's cap
 * (`sanitizeBuildId`).
 */
export function remoteBuildId(appVersion: string, bundleSha256: string): string {
  return sanitizeBuildId(
    `${sanitizeBuildId(appVersion).slice(0, 26)}-${bundleSha256.slice(0, 12)}`,
  );
}

export type RemoteLayout = {
  root: string;
  runtimeRoot: string;
  runtimeDir: (build: string) => string;
  bundlePath: (build: string) => string;
  nodeLink: (build: string) => string;
  manifestPath: (build: string) => string;
  nodeRoot: string;
  nodeDir: (version: string) => string;
  daemonDir: string;
  tokenPath: string;
  socketDir: string;
  socketPath: (protocolVersion: number, build: string) => string;
  logPath: (build: string) => string;
  claudeRecords: string;
  codexRecords: string;
  usageCaptures: string;
  /** Chat agents' logs - the daemon's `--chat-root`. */
  chatRoot: string;
};

export function remoteLayout(root: string, join: (...parts: string[]) => string): RemoteLayout {
  const runtimeRoot = join(root, 'runtime');
  const daemonDir = join(root, 'daemon');
  const nodeRoot = join(root, 'node');
  const runtimeDir = (build: string): string => join(runtimeRoot, sanitizeBuildId(build));
  const sockets = daemonLayout({ userData: root, platform: 'linux', shortTmpDir: '/tmp', join });
  return {
    root,
    runtimeRoot,
    runtimeDir,
    bundlePath: (build) => join(runtimeDir(build), BUNDLE_FILE),
    nodeLink: (build) => join(runtimeDir(build), 'node'),
    manifestPath: (build) => join(runtimeDir(build), MANIFEST_FILE),
    nodeRoot,
    nodeDir: (version) => join(nodeRoot, version),
    daemonDir,
    tokenPath: join(daemonDir, 'token'),
    // The daemon's own rule (daemon-paths.ts › daemonLayout): a long home
    // moves the sockets to `/tmp/double0-daemon-<hash of root>`.
    socketDir: sockets.socketDir ?? daemonDir,
    socketPath: (v, build) => sockets.socketPath(v, build),
    logPath: (build) => join(daemonDir, `daemon-${sanitizeBuildId(build)}.log`),
    claudeRecords: join(root, 'claude-sessions'),
    codexRecords: join(root, 'codex-sessions'),
    usageCaptures: join(root, 'agent-usage', 'captures'),
    chatRoot: join(root, 'agent-chats'),
  };
}

/** `manifest.json` in a runtime folder. */
export type RuntimeManifest = {
  build: string;
  appVersion: string;
  platform: NodePlatform;
  libc: 'glibc' | 'musl' | null;
  nodeVersion: string;
  /** 'managed' = ~/.double0/node/<version>, 'installed' = the server's own. */
  nodeSource: 'managed' | 'installed';
  bundleSha256: string;
  installedAt: number;
};

export function parseManifest(text: string): RuntimeManifest | null {
  try {
    const m = JSON.parse(text) as Partial<RuntimeManifest>;
    if (
      typeof m.build !== 'string' ||
      typeof m.appVersion !== 'string' ||
      typeof m.platform !== 'string' ||
      !isNodePlatform(m.platform) ||
      typeof m.nodeVersion !== 'string' ||
      (m.nodeSource !== 'managed' && m.nodeSource !== 'installed') ||
      typeof m.bundleSha256 !== 'string' ||
      typeof m.installedAt !== 'number'
    ) {
      return null;
    }
    return {
      build: m.build,
      appVersion: m.appVersion,
      platform: m.platform,
      libc: m.libc === 'glibc' || m.libc === 'musl' ? m.libc : null,
      nodeVersion: m.nodeVersion,
      nodeSource: m.nodeSource,
      bundleSha256: m.bundleSha256,
      installedAt: m.installedAt,
    };
  } catch {
    return null;
  }
}

/**
 * node-pty's macOS fork helper for a Node ABI, as the runtime carries it
 * (`prebuilds/darwin-<arch>/spawn-helper.abi<N>`, from the same pinned
 * release asset as that ABI's `pty.node` - pro/scripts/remote-runtime.mjs); the
 * push moves it to `build/Release/spawn-helper`, where the package looks.
 */
export function spawnHelperFile(abi: number): string {
  return `spawn-helper.abi${abi}`;
}

/** The pty prebuild file for a Node ABI and libc, as the package names it. */
export function ptyPrebuildName(abi: number, libc: 'glibc' | 'musl' | null): string {
  return `node.abi${abi}${libc === 'musl' ? '.musl' : ''}.node`;
}

// --- the host probe -----------------------------------------------------

/** What the pre-install probe reports, one JSON line. */
export type HostProbe = {
  os: string;
  machine: string;
  libc: 'glibc' | 'musl' | null;
  glibcVersion: string | null;
  home: string;
  shell: string | null;
  noexecHome: boolean;
  node: string | null;
  nodeAbi: number | null;
  /** `command -v node`, absolute. */
  nodePath: string | null;
  /**
   * The host Node's own `process.arch` - not always `uname -m`'s: an x64 Node
   * under Rosetta on an arm64 Mac needs the x64 pty build.
   */
  nodeArch: 'x64' | 'arm64' | null;
  /** Managed Node versions under `~/.double0/node/` with a `bin/node`. */
  managedNodes: string[];
  tar: boolean;
  xz: boolean;
  gzip: boolean;
  downloader: 'curl' | 'wget' | null;
  sha256: 'sha256sum' | 'shasum' | null;
  /** Runtime builds with a manifest, by folder name. */
  runtimes: string[];
};

/**
 * The probe, a POSIX `sh` script sent on the first run's stdin (`sh -s`) -
 * no Node on the host yet. Prints one JSON line. Values are read with
 * `command -v` and plain tools only; every string is JSON-escaped by
 * `j()` (backslash and double quote; control characters dropped).
 */
export const PROBE_SCRIPT = String.raw`
j() { printf '%s' "$1" | tr -d '\000-\037' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }
has() { command -v "$1" >/dev/null 2>&1; }
R="${'$'}{DOUBLE0_HOME:-$HOME/.double0}"
os=$(uname -s 2>/dev/null); mach=$(uname -m 2>/dev/null)
libc=null; glibc=null
if [ "$os" = Linux ]; then
  if ldd --version 2>&1 | grep -qi musl; then libc='"musl"';
  else
    v=$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}')
    [ -n "$v" ] || v=$(ldd --version 2>/dev/null | head -n 1 | awk '{print $NF}')
    libc='"glibc"'; [ -n "$v" ] && glibc="\"$(j "$v")\""
  fi
fi
noexec=false
if has findmnt; then findmnt -no OPTIONS -T "$HOME" 2>/dev/null | grep -q noexec && noexec=true; fi
node=null; abi=null; npath=null; narch=null
if has node; then
  nv=$(node --version 2>/dev/null); na=$(node -p process.versions.modules 2>/dev/null)
  case "$(node -p process.arch 2>/dev/null)" in x64) narch='"x64"' ;; arm64) narch='"arm64"' ;; esac
  [ -n "$nv" ] && node="\"$(j "$nv")\""
  case "$na" in ''|*[!0-9]*) ;; *) abi=$na ;; esac
  np=$(command -v node); case "$np" in /*) npath="\"$(j "$np")\"" ;; esac
fi
nodes=""
if [ -d "$R/node" ]; then
  for d in "$R"/node/*/; do
    [ -x "$d/bin/node" ] || continue
    n=$(basename "$d"); nodes="$nodes${'$'}{nodes:+,}\"$(j "$n")\""
  done
fi
dl=null; has curl && dl='"curl"' || { has wget && dl='"wget"'; }
sh256=null; has sha256sum && sh256='"sha256sum"' || { has shasum && sh256='"shasum"'; }
b() { if has "$1"; then printf true; else printf false; fi; }
rts=""
if [ -d "$R/runtime" ]; then
  for d in "$R"/runtime/*/; do
    [ -f "$d/manifest.json" ] || continue
    n=$(basename "$d"); rts="$rts${'$'}{rts:+,}\"$(j "$n")\""
  done
fi
printf '{"os":"%s","machine":"%s","libc":%s,"glibcVersion":%s,"home":"%s","shell":"%s","noexecHome":%s,"node":%s,"nodeAbi":%s,"nodePath":%s,"nodeArch":%s,"managedNodes":[%s],"tar":%s,"xz":%s,"gzip":%s,"downloader":%s,"sha256":%s,"runtimes":[%s]}\n' \
  "$(j "$os")" "$(j "$mach")" "$libc" "$glibc" "$(j "$HOME")" "$(j "${'$'}{SHELL:-}")" "$noexec" "$node" "$abi" "$npath" "$narch" "$nodes" \
  "$(b tar)" "$(b xz)" "$(b gzip)" "$dl" "$sh256" "$rts"
`;

/** The probe's JSON line out of its stdout (a noisy profile may print before it), or null. */
export function parseProbe(stdout: string): HostProbe | null {
  const lines = stdout.split('\n').reverse();
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith('{"os"')) continue;
    try {
      const p = JSON.parse(t) as HostProbe;
      if (typeof p.os !== 'string' || typeof p.machine !== 'string' || typeof p.home !== 'string') {
        return null;
      }
      return {
        os: p.os,
        machine: p.machine,
        libc: p.libc === 'glibc' || p.libc === 'musl' ? p.libc : null,
        glibcVersion: typeof p.glibcVersion === 'string' ? p.glibcVersion : null,
        home: p.home,
        shell: typeof p.shell === 'string' && p.shell ? p.shell : null,
        noexecHome: p.noexecHome === true,
        node: typeof p.node === 'string' ? p.node : null,
        nodeAbi: typeof p.nodeAbi === 'number' ? p.nodeAbi : null,
        nodePath: typeof p.nodePath === 'string' && p.nodePath.startsWith('/') ? p.nodePath : null,
        nodeArch: p.nodeArch === 'x64' || p.nodeArch === 'arm64' ? p.nodeArch : null,
        managedNodes: Array.isArray(p.managedNodes)
          ? p.managedNodes.filter((v) => typeof v === 'string')
          : [],
        tar: p.tar === true,
        xz: p.xz === true,
        gzip: p.gzip === true,
        downloader: p.downloader === 'curl' || p.downloader === 'wget' ? p.downloader : null,
        sha256: p.sha256 === 'sha256sum' || p.sha256 === 'shasum' ? p.sha256 : null,
        runtimes: Array.isArray(p.runtimes) ? p.runtimes.filter((r) => typeof r === 'string') : [],
      };
    } catch {
      return null;
    }
  }
  return null;
}

/** `uname -s` / `-m` to the platform-arch the pins and prebuilds use, or null. */
export function hostPlatform(os: string, machine: string): NodePlatform | null {
  const o = os.trim().toLowerCase();
  const m = machine.trim().toLowerCase();
  const arch =
    m === 'x86_64' || m === 'amd64' ? 'x64' : m === 'aarch64' || m === 'arm64' ? 'arm64' : null;
  if (!arch) return null;
  if (o === 'linux') return `linux-${arch}` as NodePlatform;
  if (o === 'darwin') return `darwin-${arch}` as NodePlatform;
  return null;
}

/** Platforms whose pty build the app ships: Linux and macOS. */
export const OFFERED_PLATFORMS: readonly NodePlatform[] = [
  'linux-x64',
  'linux-arm64',
  'darwin-x64',
  'darwin-arm64',
];

/** glibc below this cannot run the official Node 20+ binaries. */
export const MIN_GLIBC = [2, 28] as const;

function glibcTooOld(version: string | null): boolean {
  if (!version) return false;
  const m = /^(\d+)\.(\d+)/.exec(version);
  if (!m) return false;
  const major = Number.parseInt(m[1], 10);
  const minor = Number.parseInt(m[2], 10);
  return major < MIN_GLIBC[0] || (major === MIN_GLIBC[0] && minor < MIN_GLIBC[1]);
}

/**
 * Why double0 cannot install its runtime on a probed host, or null.
 * `managed` = the pinned Node would be used (the installed-Node path
 * skips the glibc floor; musl has only that path).
 */
export function installBlocker(probe: HostProbe, opts: { managedNode: boolean }): string | null {
  if (/MSYS|MINGW|CYGWIN|Windows/i.test(probe.os)) return 'Windows servers are not supported';
  const platform = hostPlatform(probe.os, probe.machine);
  if (!platform) return `Unsupported server: ${probe.os} ${probe.machine}`;
  if (!OFFERED_PLATFORMS.includes(platform)) {
    return `${probe.os} ${probe.machine} servers are not supported yet`;
  }
  if (!probe.tar) return 'The server has no tar';
  // The runtime goes over as a gzip'd tar (`tar -xzf -`), and so does the
  // Node fallback when there is no xz.
  if (!probe.gzip) return 'The server has no gzip';
  if (!probe.sha256) return 'The server has neither sha256sum nor shasum';
  if (probe.noexecHome) {
    return 'The home folder does not allow running programs (set DOUBLE0_HOME to another folder)';
  }
  if (opts.managedNode) {
    if (probe.libc === 'musl') {
      return "musl servers need the server's own Node (turn on Use the server's own Node)";
    }
    if (glibcTooOld(probe.glibcVersion)) {
      return `glibc ${probe.glibcVersion} is too old (2.28 or newer is needed)`;
    }
  }
  return null;
}

/**
 * The platform-arch whose pty build the runtime needs: the host's, except
 * with the server's own Node, whose `process.arch` decides (an x64 Node
 * under Rosetta on an arm64 Mac loads only an x64 `pty.node`).
 */
export function ptyPlatform(
  platform: NodePlatform,
  nodeSource: 'managed' | 'installed',
  nodeArch: 'x64' | 'arm64' | null,
): NodePlatform {
  if (nodeSource !== 'installed' || !nodeArch) return platform;
  const os = platform.split('-')[0];
  return `${os}-${nodeArch}` as NodePlatform;
}

/** The pty prebuild a runtime needs on this host: the managed Node's ABI, or the installed one's. */
export function runtimeAbi(
  nodeSource: 'managed' | 'installed',
  installedAbi: number | null,
): number {
  return nodeSource === 'installed' && installedAbi !== null ? installedAbi : NODE_ABI;
}

// --- the sweep ----------------------------------------------------------

/** How long a runtime or a Node version must sit unused before `start` removes it. */
export const RUNTIME_SWEEP_AGE_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * What `daemon.js start` may delete: runtime folders with no socket of their
 * build and no manifest write for three days (never the current build), and
 * managed Node versions no remaining runtime's manifest names.
 */
export function runtimeSweep(input: {
  runtimes: { build: string; manifestMtimeMs: number | null; nodeVersion: string | null }[];
  socketBuilds: Iterable<string>;
  nodeVersions: { version: string; mtimeMs: number }[];
  currentBuild: string;
  now: number;
  maxAgeMs?: number;
}): { runtimes: string[]; nodeVersions: string[] } {
  const age = input.maxAgeMs ?? RUNTIME_SWEEP_AGE_MS;
  const live = new Set(input.socketBuilds);
  const current = sanitizeBuildId(input.currentBuild);
  const runtimes: string[] = [];
  const kept: typeof input.runtimes = [];
  for (const r of input.runtimes) {
    const old = r.manifestMtimeMs === null || input.now - r.manifestMtimeMs >= age;
    if (r.build !== current && !live.has(r.build) && old) runtimes.push(r.build);
    else kept.push(r);
  }
  const named = new Set(kept.map((r) => r.nodeVersion).filter((v): v is string => !!v));
  const nodeVersions = input.nodeVersions
    .filter((n) => !named.has(n.version) && input.now - n.mtimeMs >= age)
    .map((n) => n.version);
  return { runtimes, nodeVersions };
}
