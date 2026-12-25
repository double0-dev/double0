import { describe, expect, it } from 'vitest';
import {
  NODE_ABI,
  NODE_PLATFORMS,
  NODE_VERSION,
  SUPPORTED_ABIS,
  installedNodeProblem,
  nodePin,
} from './node-pins';

describe('the Node pins', () => {
  it('give every offered platform-arch an URL and a 64-hex sha256, in both archives', () => {
    for (const platform of NODE_PLATFORMS) {
      for (const archive of ['tar.xz', 'tar.gz'] as const) {
        const pin = nodePin(platform, archive)!;
        expect(pin.url).toBe(
          `https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-${platform}.${archive}`,
        );
        expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(pin.dirName).toBe(`node-${NODE_VERSION}-${platform}`);
      }
    }
  });

  it('never repeats a hash (a copy-paste slip would accept the wrong tarball)', () => {
    const all = NODE_PLATFORMS.flatMap((p) => [
      nodePin(p, 'tar.xz')!.sha256,
      nodePin(p, 'tar.gz')!.sha256,
    ]);
    expect(new Set(all).size).toBe(all.length);
  });

  it('pins a Node the pty package supports, whose ABI it ships', () => {
    // @homebridge/node-pty-prebuilt-multiarch 0.13.1: engines >=18 <25.
    const major = Number.parseInt(NODE_VERSION.slice(1), 10);
    expect(major).toBeGreaterThanOrEqual(18);
    expect(major).toBeLessThan(25);
    expect(SUPPORTED_ABIS).toContain(NODE_ABI);
  });

  it('offers nothing for a platform it does not know', () => {
    expect(nodePin('win32-x64')).toBeNull();
    expect(nodePin('linux-ppc64')).toBeNull();
  });
});

describe('the installed Node check', () => {
  it('accepts 18 to 24 with a shipped ABI', () => {
    expect(installedNodeProblem('v22.11.0', 127)).toBeNull();
    expect(installedNodeProblem('v18.20.0', 108)).toBeNull();
  });

  it('says why it refuses one', () => {
    expect(installedNodeProblem(null, null)).toMatch(/No node/);
    expect(installedNodeProblem('v16.20.0', 93)).toMatch(/not supported/);
    expect(installedNodeProblem('v25.0.0', 141)).toMatch(/not supported/);
    expect(installedNodeProblem('v22.11.0', 999)).toMatch(/no matching terminal build/);
  });
});
