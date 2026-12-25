import { describe, expect, it } from 'vitest';
// The release script's pure helpers (scripts/release-feed.mjs): the check
// before a draft goes live, and the releases.json the app reads.
import {
  buildRelease,
  classifyFile,
  draftProblems,
  parseLatestYml,
  parseNotes,
} from '../../../scripts/release-feed.mjs';

const LATEST_MAC = `version: 0.5.0
files:
  - url: double0-0.5.0-arm64-mac.zip
    sha512: zipsha==
    size: 95000000
    blockMapSize: 100
  - url: double0-0.5.0-arm64.dmg
    sha512: dmgsha==
    size: 91234567
  - url: double0-0.5.0-x64.dmg
    sha512: x64sha==
    size: 93000000
path: double0-0.5.0-arm64-mac.zip
sha512: zipsha==
releaseDate: '2026-08-21T10:00:00.000Z'
`;

const LATEST_WIN = `version: 0.5.0
files:
  - url: double0-0.5.0-setup.exe
    sha512: exesha==
    size: 96500000
path: double0-0.5.0-setup.exe
sha512: exesha==
releaseDate: '2026-08-21T10:05:00.000Z'
`;

describe('parseLatestYml', () => {
  it('reads version, releaseDate and every file with size + sha512', () => {
    const y = parseLatestYml(LATEST_MAC);
    expect(y.version).toBe('0.5.0');
    expect(y.releaseDate).toBe('2026-08-21T10:00:00.000Z');
    expect(y.files).toHaveLength(3);
    expect(y.files[1]).toMatchObject({
      url: 'double0-0.5.0-arm64.dmg',
      sha512: 'dmgsha==',
      size: 91234567,
    });
  });
});

describe('parseNotes', () => {
  it('keeps only bullet lines, trimmed', () => {
    expect(parseNotes('# v0.5.0\n\n- First thing.\n* Second thing  \nnot a bullet\n-\n')).toEqual([
      'First thing.',
      'Second thing',
    ]);
  });
  it('drops the bold group labels of the grouped changelog style and keeps every bullet, in order', () => {
    // releases/<version>.md doubles as the tag message (releases/README.md):
    // the `**New**` / `**Fixed**` lines must not leak into the feed as notes.
    const md = '**New**\n\n- Sessions can be renamed\n\n**Fixed**\n\n- Tabs survive sleep\n';
    expect(parseNotes(md)).toEqual(['Sessions can be renamed', 'Tabs survive sleep']);
  });
});

describe('classifyFile', () => {
  it('routes installers to their platform with arch/kind, and drops updater-only artifacts', () => {
    expect(classifyFile('double0-0.5.0-arm64.dmg')).toEqual({ platform: 'mac', arch: 'arm64' });
    expect(classifyFile('double0-0.5.0.dmg')).toEqual({ platform: 'mac', arch: 'x64' });
    expect(classifyFile('double0-0.5.0-setup.exe')).toEqual({ platform: 'windows', arch: 'x64' });
    expect(classifyFile('double0-0.5.0.AppImage')).toEqual({
      platform: 'linux',
      arch: 'x64',
      kind: 'AppImage',
    });
    expect(classifyFile('double0-0.5.0.deb')).toEqual({
      platform: 'linux',
      arch: 'x64',
      kind: 'deb',
    });
    expect(classifyFile('double0-0.5.0-arm64-mac.zip')).toBeNull();
    expect(classifyFile('double0-0.5.0-arm64.dmg.blockmap')).toBeNull();
  });
});

describe('buildRelease', () => {
  it('builds the per-platform lists with absolute URLs', () => {
    const entry = buildRelease({
      version: '0.5.0',
      date: '2026-08-21',
      notes: ['n1'],
      ymls: [parseLatestYml(LATEST_MAC), parseLatestYml(LATEST_WIN)],
      base: 'https://releases.example/',
    });
    expect(entry.files.mac.map((f) => f.name)).toEqual([
      'double0-0.5.0-arm64.dmg',
      'double0-0.5.0-x64.dmg',
    ]);
    expect(entry.files.mac[0]).toMatchObject({
      url: 'https://releases.example/double0-0.5.0-arm64.dmg',
      size: 91234567,
      sha512: 'dmgsha==',
      arch: 'arm64',
    });
    expect(entry.files.windows[0].name).toBe('double0-0.5.0-setup.exe');
    expect(entry.files.linux).toEqual([]);
  });
});

describe('draftProblems - what may not go live', () => {
  const V = '0.9.0';
  const file = (name: string, size: number): string =>
    `  - url: ${name}\n    sha512: ${size}sha==\n    size: ${size}\n`;
  const yml = (version: string, files: [string, number][]): string =>
    `version: ${version}\nfiles:\n${files.map(([n, s]) => file(n, s)).join('')}releaseDate: '2026-12-26T10:00:00.000Z'\n`;
  const FILES: Record<string, [string, number][]> = {
    'latest-mac.yml': [
      [`double0-desktop-${V}-arm64.zip`, 1],
      [`double0-desktop-${V}-x64.zip`, 2],
      [`double0-desktop-${V}-arm64.dmg`, 3],
      [`double0-desktop-${V}-x64.dmg`, 4],
    ],
    'latest.yml': [[`double0-desktop-${V}-setup.exe`, 5]],
    'latest-linux.yml': [
      [`double0-desktop-${V}.AppImage`, 6],
      [`double0-desktop_${V}_amd64.deb`, 7],
    ],
  };
  const draft = () => ({
    version: V,
    ymls: Object.fromEntries(Object.entries(FILES).map(([n, files]) => [n, yml(V, files)])),
    assets: Object.values(FILES)
      .flat()
      .map(([name, size]) => ({ name, size })),
  });

  it('passes a draft that holds all three platforms', () => {
    expect(draftProblems(draft())).toEqual([]);
  });

  it('refuses one whose mac files are not in yet - the usual reason to wait', () => {
    const d = draft();
    delete d.ymls['latest-mac.yml'];
    expect(draftProblems(d)).toEqual(['latest-mac.yml is missing']);
  });

  it('refuses a mac build of one arch: Intel Macs would be offered nothing', () => {
    const d = draft();
    d.ymls['latest-mac.yml'] = yml(
      V,
      FILES['latest-mac.yml'].filter(([n]) => n.includes('arm64')),
    );
    expect(draftProblems(d)).toEqual([
      'latest-mac.yml lists no *-x64.dmg',
      'latest-mac.yml lists no *-x64.zip',
    ]);
  });

  it('refuses an upload that was interrupted', () => {
    const d = draft();
    const assets = d.assets.map((a, i) => ({ ...a, state: i === 0 ? 'starter' : 'uploaded' }));
    expect(draftProblems({ ...d, assets })).toEqual([
      `double0-desktop-${V}-arm64.zip did not finish uploading`,
    ]);
  });

  it('refuses a file that did not arrive whole, and a yml of another version', () => {
    const d = draft();
    d.assets[0].size = 0;
    d.assets = d.assets.filter((a) => !a.name.endsWith('.exe'));
    d.ymls['latest-linux.yml'] = yml('0.8.12', FILES['latest-linux.yml']);
    expect(draftProblems(d)).toEqual([
      `double0-desktop-${V}-arm64.zip is 0 bytes, latest-mac.yml says 1`,
      `latest.yml names double0-desktop-${V}-setup.exe, which is not in the release`,
      'latest-linux.yml is of 0.8.12, not 0.9.0',
    ]);
  });
});
