import { describe, expect, it } from 'vitest';
// The matrix the release and trial workflows build from
// (scripts/release-targets.mjs).
import { TARGETS, releaseMatrix } from '../../../scripts/release-targets.mjs';

describe('releaseMatrix', () => {
  it('lists every named target once, in catalog order', () => {
    expect(releaseMatrix(['linux', 'win', 'linux']).include.map((t) => t.name)).toEqual([
      'win',
      'linux',
    ]);
  });

  it('refuses an empty selection and an unknown target', () => {
    expect(() => releaseMatrix(['', ' '])).toThrow(/no target selected/);
    expect(() => releaseMatrix(['macos'])).toThrow(/unknown target.*macos/);
  });

  it('builds both mac architectures in one run - one latest-mac.yml has to list both', () => {
    const mac = releaseMatrix(['mac']).include;
    expect(mac).toHaveLength(1);
    expect(mac[0]).toMatchObject({ flags: '--mac --arm64 --x64', yml: 'latest-mac.yml' });
  });

  it('runs on hosted runners only - a pull request could run code on our own', () => {
    for (const t of TARGETS) expect(t.os).toMatch(/^(macos|windows|ubuntu)-/);
  });
});
