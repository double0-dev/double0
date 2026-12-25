import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  findRelease,
  parseReleaseRepo,
  parseReleasesFeed,
  readReleaseRepo,
  releaseDownloadBase,
  releasePage,
} from './releases-feed';

const FEED = {
  schemaVersion: 1,
  updatedAt: '2026-08-21T10:00:00.000Z',
  releases: [
    { version: '0.4.2', date: '2026-07-30', notes: ['older'], files: { mac: [] } },
    {
      version: '0.5.0',
      date: '2026-08-21',
      notes: ['Update notifications', 'Jira boards'],
      files: {
        mac: [
          {
            name: 'double0-0.5.0-arm64.dmg',
            url: 'https://r/double0-0.5.0-arm64.dmg',
            size: 10,
            sha512: 'x',
            arch: 'arm64',
          },
        ],
        linux: [{ name: 'double0-0.5.0.deb', url: 'https://r/d.deb', kind: 'deb', extra: true }],
      },
      futureField: { ok: true },
    },
  ],
};

describe('parseReleasesFeed', () => {
  it('parses, tolerates unknown fields, and sorts newest first', () => {
    const feed = parseReleasesFeed(JSON.stringify(FEED));
    expect(feed.releases.map((r) => r.version)).toEqual(['0.5.0', '0.4.2']);
    expect(feed.releases[0].files.linux[0].kind).toBe('deb');
    expect(feed.releases[0].files.windows).toEqual([]);
  });
  it('defaults notes/files when a release omits them', () => {
    const feed = parseReleasesFeed(JSON.stringify({ releases: [{ version: '1.0.0' }] }));
    expect(feed.releases[0].notes).toEqual([]);
    expect(feed.releases[0].files.mac).toEqual([]);
  });
  it('rejects a document without a releases array', () => {
    expect(() => parseReleasesFeed('{"nope":1}')).toThrow();
    expect(() => parseReleasesFeed('not json')).toThrow();
  });
});

describe('findRelease', () => {
  it('matches by version with or without a leading v', () => {
    const feed = parseReleasesFeed(JSON.stringify(FEED));
    expect(findRelease(feed, 'v0.5.0')?.notes).toEqual(['Update notifications', 'Jira boards']);
    expect(findRelease(feed, '0.9.9')).toBeNull();
  });
});

describe('the release repository', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });
  it('parses the github provider electron-builder bakes in', () => {
    const repo = { owner: 'acme', repo: 'production-pipeline' };
    expect(
      parseReleaseRepo(
        'owner: acme\nrepo: production-pipeline\nprovider: github\nreleaseType: release\n',
      ),
    ).toEqual(repo);
    expect(releaseDownloadBase(repo, '0.9.0')).toBe(
      'https://github.com/acme/production-pipeline/releases/download/v0.9.0',
    );
    expect(releasePage(repo, '0.9.0')).toBe(
      'https://github.com/acme/production-pipeline/releases/tag/v0.9.0',
    );
    expect(releasePage(repo)).toBe('https://github.com/acme/production-pipeline/releases');
  });
  it('is null for a missing file, another provider or half a repository', () => {
    expect(parseReleaseRepo('provider: generic\nurl: https://releases.example\n')).toBeNull();
    expect(parseReleaseRepo('provider: github\nowner: acme\n')).toBeNull();
    expect(parseReleaseRepo('provider: github\nowner: a/b\nrepo: x\n')).toBeNull();
    expect(readReleaseRepo('/definitely/not/here.yml')).toBeNull();
  });
  it('reads the file from disk', () => {
    dir = mkdtempSync(join(tmpdir(), 'double0-feed-'));
    const p = join(dir, 'app-update.yml');
    writeFileSync(
      p,
      'provider: github\nowner: acme\nrepo: production-pipeline\nupdaterCacheDirName: x\n',
    );
    expect(readReleaseRepo(p)).toEqual({ owner: 'acme', repo: 'production-pipeline' });
  });
});
