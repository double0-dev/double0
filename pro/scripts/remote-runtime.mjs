/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain ESM
   build script, no type annotations; typed for consumers in remote-runtime.d.mts */
// The remote daemon runtime: the
// daemon entry bundled with every dependency inlined but the pty package, and
// beside it the pty package's own JS plus its prebuilds - what the app pushes
// to a host's `~/.double0/runtime/<build>/`. Built after main by a plugin in
// electron.vite.config.ts into `out/main/remote/`; check-remote-runtime.mjs
// checks it after every build.
//
// Linux prebuilds ship inside the npm package. The macOS ones are the
// package's release assets: downloaded once into `resources/remote/pty/`
// (gitignored) and accepted only when the tarball AND each file match
// scripts/remote-runtime-pins.json. Each ABI's `spawn-helper` (node-pty forks
// through it on macOS, from `build/Release/`) travels as
// `prebuilds/darwin-<arch>/spawn-helper.abi<N>`; the push moves the one that
// matches the pushed `pty.node` into place (pro/main/hosts/runtime-install.ts).
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

export const PTY_PACKAGE = '@homebridge/node-pty-prebuilt-multiarch';
/** Host platforms the app offers. */
export const REMOTE_PLATFORMS = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'];
/** The platforms whose prebuilds come from the pinned release assets, not the npm package. */
export const DOWNLOADED_PLATFORMS = ['darwin-x64', 'darwin-arm64'];
/** Where the downloaded prebuilds are kept between builds (relative to the repo). */
export const PTY_CACHE_DIR = join('resources', 'remote', 'pty');
/** The pinned macOS prebuilds. */
export function remotePins(root) {
  return JSON.parse(readFileSync(join(root, 'pro', 'scripts', 'remote-runtime-pins.json'), 'utf8'));
}

export function sha256Of(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The spawn helper a darwin runtime carries for one ABI. */
export function spawnHelperName(abi) {
  return `spawn-helper.abi${abi}`;
}

/**
 * The cached files of one pin, checked against its sha256s: [] when all are
 * there and right, else what is missing or wrong.
 */
export function pinProblems(root, pin) {
  const dir = join(root, PTY_CACHE_DIR, pin.platform);
  const want = [
    [join(dir, `node.abi${pin.abi}.node`), pin.files['build/Release/pty.node']],
    [join(dir, spawnHelperName(pin.abi)), pin.files['build/Release/spawn-helper']],
  ];
  const problems = [];
  for (const [file, sha] of want) {
    if (!existsSync(file)) problems.push(`${relative(root, file)} missing`);
    else if (sha256Of(readFileSync(file)) !== sha)
      problems.push(`${relative(root, file)} does not match its pin`);
  }
  return problems;
}

/**
 * Download every macOS prebuild the cache lacks (or holds wrong), verified
 * against the pins - the tarball first, then each file in it. Returns the
 * problems left (a failed download, a hash that does not match); never writes
 * an unverified file into the cache.
 */
export async function fetchDarwinPty({ root, fetchImpl = fetch, log = () => {} }) {
  const pins = remotePins(root);
  const problems = [];
  const tar = await import('tar');
  for (const pin of pins.darwin) {
    if (pinProblems(root, pin).length === 0) continue;
    let body;
    try {
      const res = await fetchImpl(pin.url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      body = Buffer.from(await res.arrayBuffer());
    } catch (err) {
      problems.push(`${pin.platform} abi ${pin.abi}: download failed (${err?.message ?? err})`);
      continue;
    }
    if (sha256Of(body) !== pin.sha256) {
      problems.push(`${pin.platform} abi ${pin.abi}: the download does not match its pin`);
      continue;
    }
    const scratch = mkdtempSync(join(tmpdir(), 'd0-pty-'));
    try {
      const archive = join(scratch, 'pty.tar.gz');
      writeFileSync(archive, body);
      await tar.x({ file: archive, cwd: scratch });
      const pty = readFileSync(join(scratch, 'build', 'Release', 'pty.node'));
      const helper = readFileSync(join(scratch, 'build', 'Release', 'spawn-helper'));
      if (
        sha256Of(pty) !== pin.files['build/Release/pty.node'] ||
        sha256Of(helper) !== pin.files['build/Release/spawn-helper']
      ) {
        problems.push(
          `${pin.platform} abi ${pin.abi}: a file in the download does not match its pin`,
        );
        continue;
      }
      const dir = join(root, PTY_CACHE_DIR, pin.platform);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `node.abi${pin.abi}.node`), pty);
      writeFileSync(join(dir, spawnHelperName(pin.abi)), helper);
      chmodSync(join(dir, spawnHelperName(pin.abi)), 0o755);
      log(`fetched the ${pin.platform} pty build for abi ${pin.abi}`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  return problems;
}
/** Node ABIs a host may run: the pinned Node 24 (137) and the installed-Node range. */
export const REMOTE_ABIS = [108, 115, 127, 137];
export const BUNDLE_FILE = 'daemon-remote.js';

/** The prebuild file names a platform ships, glibc and musl. */
export function prebuildNames() {
  return REMOTE_ABIS.flatMap((abi) => [`node.abi${abi}.node`, `node.abi${abi}.musl.node`]);
}

/**
 * Bundle + pty package into `outDir` (emptied first). `esbuild` is the module.
 * `fetchImpl` / `log` reach the macOS prebuild download; a build that cannot
 * get them leaves them out (a dev build offline still works) and
 * check-remote-runtime.mjs fails a release build without them.
 */
export async function buildRemoteRuntime({
  root,
  outDir,
  esbuild,
  define = {},
  alias = {},
  fetchImpl,
  log = (m) => console.warn(`[remote-runtime] ${m}`),
}) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  await esbuild.build({
    entryPoints: [join(root, 'src/main/daemon/daemon-main.ts')],
    outfile: join(outDir, BUNDLE_FILE),
    bundle: true,
    platform: 'node',
    // CommonJS: a host's Node 18 / 20 has no ESM syntax detection, and a
    // `.js` with no package.json beside it is CommonJS there.
    format: 'cjs',
    target: 'node18',
    external: [PTY_PACKAGE, 'electron'],
    define,
    // The `@pro/*` entries (scripts/pro-paths.mjs): the daemon entry imports
    // `@pro/daemon`, which esbuild cannot resolve on its own.
    alias,
    legalComments: 'none',
    logLevel: 'warning',
  });
  const pkgSrc = dirname(join(root, 'node_modules', PTY_PACKAGE, 'package.json'));
  const pkgDst = join(outDir, 'node_modules', PTY_PACKAGE);
  mkdirSync(join(pkgDst, 'lib'), { recursive: true });
  cpSync(join(pkgSrc, 'package.json'), join(pkgDst, 'package.json'));
  for (const file of listFiles(join(pkgSrc, 'lib'))) {
    if (!file.endsWith('.js') || file.endsWith('.test.js')) continue;
    const rel = relative(join(pkgSrc, 'lib'), file);
    mkdirSync(dirname(join(pkgDst, 'lib', rel)), { recursive: true });
    cpSync(file, join(pkgDst, 'lib', rel));
  }
  for (const platform of REMOTE_PLATFORMS) {
    if (DOWNLOADED_PLATFORMS.includes(platform)) continue;
    mkdirSync(join(pkgDst, 'prebuilds', platform), { recursive: true });
    for (const name of prebuildNames()) {
      const src = join(pkgSrc, 'prebuilds', platform, name);
      if (existsSync(src)) cpSync(src, join(pkgDst, 'prebuilds', platform, name));
    }
  }
  const missing = await fetchDarwinPty({ root, fetchImpl, log });
  for (const problem of missing) log(problem);
  copyDarwinPty(root, pkgDst);
}

/** The verified macOS prebuilds from the cache into a runtime's pty package. */
export function copyDarwinPty(root, pkgDst) {
  for (const pin of remotePins(root).darwin) {
    // Only files that match their pins ever reach a runtime.
    if (pinProblems(root, pin).length > 0) continue;
    const src = join(root, PTY_CACHE_DIR, pin.platform);
    const dst = join(pkgDst, 'prebuilds', pin.platform);
    mkdirSync(dst, { recursive: true });
    cpSync(join(src, `node.abi${pin.abi}.node`), join(dst, `node.abi${pin.abi}.node`));
    cpSync(join(src, spawnHelperName(pin.abi)), join(dst, spawnHelperName(pin.abi)));
    chmodSync(join(dst, spawnHelperName(pin.abi)), 0o755);
  }
}

function listFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}

/**
 * Problems with a built runtime folder, one line each (empty = fine): the
 * bundle requires nothing from node_modules but the pty package (and Node's
 * own modules), and every offered platform has a glibc prebuild for every ABI.
 */
export function checkRemoteRuntime(outDir) {
  const problems = [];
  const bundle = join(outDir, BUNDLE_FILE);
  let source;
  try {
    source = readFileSync(bundle, 'utf8');
  } catch {
    return [`${bundle} not found - build first`];
  }
  const required = new Set();
  for (const m of source.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) required.add(m[1]);
  for (const m of source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) required.add(m[1]);
  for (const name of required) {
    if (name.startsWith('node:') || name.startsWith('.') || name === PTY_PACKAGE) continue;
    if (BUILTINS.has(name.split('/')[0])) continue;
    problems.push(`${BUNDLE_FILE} requires ${name} from node_modules`);
  }
  if (required.has('electron')) problems.push(`${BUNDLE_FILE} requires electron`);
  const pkg = join(outDir, 'node_modules', PTY_PACKAGE);
  if (!existsSync(join(pkg, 'lib', 'index.js')))
    problems.push(`${PTY_PACKAGE}/lib/index.js missing`);
  for (const platform of REMOTE_PLATFORMS) {
    for (const abi of REMOTE_ABIS) {
      const file = join(pkg, 'prebuilds', platform, `node.abi${abi}.node`);
      if (!existsSync(file)) problems.push(`no pty build for ${platform} abi ${abi}`);
      // node-pty forks through its helper on macOS.
      if (
        platform.startsWith('darwin') &&
        !existsSync(join(pkg, 'prebuilds', platform, spawnHelperName(abi)))
      ) {
        problems.push(`no spawn-helper for ${platform} abi ${abi}`);
      }
    }
  }
  return problems;
}

/** A problem only the macOS pty download fixes (a build made offline). */
export function isDownloadProblem(problem) {
  return DOWNLOADED_PLATFORMS.some((platform) => problem.includes(` ${platform} `));
}

const BUILTINS = new Set([
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'stream',
  'string_decoder',
  'timers',
  'tls',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'worker_threads',
  'zlib',
]);
