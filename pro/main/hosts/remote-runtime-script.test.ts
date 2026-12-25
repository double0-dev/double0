import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUNDLE_FILE,
  DOWNLOADED_PLATFORMS,
  PTY_CACHE_DIR,
  PTY_PACKAGE,
  REMOTE_ABIS,
  REMOTE_PLATFORMS,
  checkRemoteRuntime,
  copyDarwinPty,
  isDownloadProblem,
  fetchDarwinPty,
  pinProblems,
  remotePins,
  spawnHelperName,
  type RemotePtyPin,
} from '../../scripts/remote-runtime.mjs';
import { OFFERED_PLATFORMS } from './runtime-layout';
import { SUPPORTED_ABIS } from './node-pins';

/**
 * The macOS half of the remote runtime build:
 * the pinned pty release assets, what the download accepts, and what
 * check-remote-runtime.mjs demands of a built runtime.
 */

const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
const scratch: string[] = [];
afterEach(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('the pinned macOS pty builds', () => {
  const pins = remotePins(process.cwd());

  it('cover every macOS platform the app offers, for every ABI a host may run', () => {
    expect(DOWNLOADED_PLATFORMS).toEqual(['darwin-x64', 'darwin-arm64']);
    for (const platform of OFFERED_PLATFORMS) expect(REMOTE_PLATFORMS).toContain(platform);
    expect([...SUPPORTED_ABIS]).toEqual(REMOTE_ABIS);
    for (const platform of DOWNLOADED_PLATFORMS) {
      for (const abi of REMOTE_ABIS) {
        const pin = pins.darwin.find((p) => p.platform === platform && p.abi === abi);
        expect(pin, `${platform} abi ${abi}`).toBeDefined();
      }
    }
  });

  it('name the package version the app installs, with a sha256 for the tarball and each file', () => {
    const pkg = JSON.parse(
      readFileSync(join('node_modules', PTY_PACKAGE, 'package.json'), 'utf8'),
    ) as { version: string };
    expect(pins.package).toBe(PTY_PACKAGE);
    expect(pins.version).toBe(pkg.version);
    for (const pin of pins.darwin) {
      expect(pin.url).toBe(
        `https://github.com/homebridge/node-pty-prebuilt-multiarch/releases/download/v${pins.version}/node-pty-prebuilt-multiarch-v${pins.version}-node-v${pin.abi}-${pin.platform}.tar.gz`,
      );
      for (const value of [
        pin.sha256,
        pin.files['build/Release/pty.node'],
        pin.files['build/Release/spawn-helper'],
      ]) {
        expect(value).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  });
});

/** A scratch repo root with one pin over a tarball made here. */
async function fakeRoot(contents: { pty: string; helper: string }) {
  const root = mkdtempSync(join(tmpdir(), 'd0-rt-'));
  scratch.push(root);
  const stage = join(root, 'stage');
  mkdirSync(join(stage, 'build', 'Release'), { recursive: true });
  writeFileSync(join(stage, 'build', 'Release', 'pty.node'), contents.pty);
  writeFileSync(join(stage, 'build', 'Release', 'spawn-helper'), contents.helper);
  const tar = await import('tar');
  const file = join(root, 'pty.tar.gz');
  await tar.c({ gzip: true, cwd: stage, file, portable: true }, ['build']);
  const body = readFileSync(file);
  const pin: RemotePtyPin = {
    platform: 'darwin-arm64',
    abi: 137,
    url: 'https://example.test/pty.tar.gz',
    sha256: sha(body),
    files: {
      'build/Release/pty.node': sha('pty 137'),
      'build/Release/spawn-helper': sha('helper 137'),
    },
  };
  mkdirSync(join(root, 'pro', 'scripts'), { recursive: true });
  const writePins = (p: RemotePtyPin): void =>
    writeFileSync(
      join(root, 'pro', 'scripts', 'remote-runtime-pins.json'),
      JSON.stringify({ package: PTY_PACKAGE, version: '0.13.1', source: '', darwin: [p] }),
    );
  writePins(pin);
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length),
  });
  return { root, pin, writePins, fetchImpl, body };
}

describe('fetching the macOS pty builds', () => {
  it('keeps a download only when the tarball and each file match their pins', async () => {
    const { root, pin, fetchImpl } = await fakeRoot({ pty: 'pty 137', helper: 'helper 137' });
    expect(pinProblems(root, pin)).toHaveLength(2);
    expect(await fetchDarwinPty({ root, fetchImpl })).toEqual([]);
    expect(pinProblems(root, pin)).toEqual([]);
    const helper = join(root, PTY_CACHE_DIR, 'darwin-arm64', spawnHelperName(137));
    expect(readFileSync(helper, 'utf8')).toBe('helper 137');
    expect(statSync(helper).mode & 0o111).toBe(0o111);
    // Cached: the next build downloads nothing.
    let asked = 0;
    await fetchDarwinPty({
      root,
      fetchImpl: async () => {
        asked += 1;
        return fetchImpl();
      },
    });
    expect(asked).toBe(0);
  });

  it('refuses a tarball that is not the pinned one, and writes nothing', async () => {
    const { root, pin, writePins, fetchImpl } = await fakeRoot({
      pty: 'pty 137',
      helper: 'helper 137',
    });
    writePins({ ...pin, sha256: 'a'.repeat(64) });
    expect(await fetchDarwinPty({ root, fetchImpl })).toEqual([
      'darwin-arm64 abi 137: the download does not match its pin',
    ]);
    expect(existsSync(join(root, PTY_CACHE_DIR))).toBe(false);
  });

  it('refuses a pinned tarball whose files are not the pinned ones', async () => {
    const { root, fetchImpl, body } = await fakeRoot({ pty: 'tampered', helper: 'helper 137' });
    const pinsFile = join(root, 'pro', 'scripts', 'remote-runtime-pins.json');
    const pins = JSON.parse(readFileSync(pinsFile, 'utf8'));
    pins.darwin[0].sha256 = sha(body);
    writeFileSync(pinsFile, JSON.stringify(pins));
    expect(await fetchDarwinPty({ root, fetchImpl })).toEqual([
      'darwin-arm64 abi 137: a file in the download does not match its pin',
    ]);
    expect(existsSync(join(root, PTY_CACHE_DIR))).toBe(false);
  });

  it('reports a failed download and carries on', async () => {
    const { root } = await fakeRoot({ pty: 'pty 137', helper: 'helper 137' });
    const problems = await fetchDarwinPty({
      root,
      fetchImpl: async () => ({
        ok: false,
        status: 404,
        arrayBuffer: async () => new ArrayBuffer(0),
      }),
    });
    expect(problems).toEqual(['darwin-arm64 abi 137: download failed (HTTP 404)']);
  });

  it('copies only verified files into a runtime', async () => {
    const { root, fetchImpl } = await fakeRoot({ pty: 'pty 137', helper: 'helper 137' });
    await fetchDarwinPty({ root, fetchImpl });
    // Someone edits the cache: that file no longer reaches a runtime.
    writeFileSync(join(root, PTY_CACHE_DIR, 'darwin-arm64', 'node.abi137.node'), 'edited');
    const pkg = join(root, 'out', 'node_modules', PTY_PACKAGE);
    copyDarwinPty(root, pkg);
    expect(existsSync(join(pkg, 'prebuilds', 'darwin-arm64', 'node.abi137.node'))).toBe(false);
  });
});

describe('check-remote-runtime', () => {
  it('fails a runtime without the macOS builds and their spawn helpers', () => {
    const out = mkdtempSync(join(tmpdir(), 'd0-check-'));
    scratch.push(out);
    writeFileSync(join(out, BUNDLE_FILE), "require('node:fs');\n");
    const pkg = join(out, 'node_modules', PTY_PACKAGE);
    mkdirSync(join(pkg, 'lib'), { recursive: true });
    writeFileSync(join(pkg, 'lib', 'index.js'), '');
    for (const platform of REMOTE_PLATFORMS) {
      mkdirSync(join(pkg, 'prebuilds', platform), { recursive: true });
      for (const abi of REMOTE_ABIS) {
        writeFileSync(join(pkg, 'prebuilds', platform, `node.abi${abi}.node`), '');
        if (platform.startsWith('darwin') && abi !== 137) {
          writeFileSync(join(pkg, 'prebuilds', platform, spawnHelperName(abi)), '');
        }
      }
    }
    expect(checkRemoteRuntime(out)).toEqual([
      'no spawn-helper for darwin-x64 abi 137',
      'no spawn-helper for darwin-arm64 abi 137',
    ]);
    for (const platform of DOWNLOADED_PLATFORMS) {
      writeFileSync(join(pkg, 'prebuilds', platform, spawnHelperName(137)), '');
    }
    expect(checkRemoteRuntime(out)).toEqual([]);
  });
});

describe('a lenient check (pnpm build offline)', () => {
  it('tells the macOS download problems from the rest', () => {
    expect(isDownloadProblem('no pty build for darwin-arm64 abi 137')).toBe(true);
    expect(isDownloadProblem('no spawn-helper for darwin-x64 abi 108')).toBe(true);
    expect(isDownloadProblem('no pty build for linux-x64 abi 137')).toBe(false);
    expect(isDownloadProblem('daemon-remote.js requires left-pad from node_modules')).toBe(false);
  });
});
