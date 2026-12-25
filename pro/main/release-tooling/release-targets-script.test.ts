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

  it('builds nothing for macOS on a hosted runner - the signing key stays on the Mac', () => {
    expect(() => releaseMatrix(['mac'])).toThrow(/unknown target/);
    expect(JSON.stringify(TARGETS)).not.toMatch(/mac|self-hosted/);
  });
});
