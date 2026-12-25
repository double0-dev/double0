import { describe, expect, it } from 'vitest';
import { mergeMacYmls } from '../../../scripts/merge-mac-yml.mjs';
import { draftProblems, parseLatestYml } from '../../../scripts/release-feed.mjs';

// The signed mac apps are packaged one at a time; every Mac reads one yml.
const yml = (arch: string, version = '1.2.3'): string => `version: ${version}
files:
  - url: app-${arch}.zip
    sha512: ${arch}zip$&==
    size: 1
  - url: app-${arch}.dmg
    sha512: ${arch}dmg==
    size: 2
path: app-${arch}.zip
sha512: ${arch}zip$&==
releaseDate: '2026-01-02T03:04:05.000Z'
`;

describe('mergeMacYmls', () => {
  it("lists every file of both, checksums untouched, under the first one's head", () => {
    const merged = mergeMacYmls([yml('x64'), yml('arm64')]);
    const doc = parseLatestYml(merged);
    expect(doc.version).toBe('1.2.3');
    expect(doc.files).toEqual([
      ...parseLatestYml(yml('x64')).files,
      ...parseLatestYml(yml('arm64')).files,
    ]);
    expect(merged.match(/^path: .*/gm)).toEqual(['path: app-x64.zip']);
    expect(merged).toMatch(/^releaseDate: /m);
  });

  it('makes a yml the publish check takes for macOS, which one alone is not', () => {
    const about = (text: string): string[] =>
      draftProblems({
        version: '1.2.3',
        ymls: { 'latest-mac.yml': text },
        assets: ['x64', 'arm64'].flatMap((a) => [
          { name: `app-${a}.zip`, size: 1 },
          { name: `app-${a}.dmg`, size: 2 },
        ]),
      }).filter((p) => p.includes('mac'));
    expect(about(mergeMacYmls([yml('x64'), yml('arm64')]))).toEqual([]);
    expect(about(yml('x64'))).not.toEqual([]);
  });

  it('refuses two versions, the same file twice and a yml with no files', () => {
    expect(() => mergeMacYmls([yml('x64'), yml('arm64', '1.2.4')])).toThrow(/not one version/);
    expect(() => mergeMacYmls([yml('x64'), yml('x64')])).toThrow(/same file/);
    expect(() => mergeMacYmls([yml('x64'), 'version: 1.2.3\n'])).toThrow(/lists no file/);
  });
});
