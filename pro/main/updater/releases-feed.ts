import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { compareVersions } from './updater-state';

/**
 * `releases.json` - an asset of every GitHub release, next to
 * electron-builder's `latest-*.yml`. electron-updater reads the yml (version +
 * installers + sha512); this file adds what the yml lacks - release notes as a
 * list, and the date. Schema v1; unknown fields are tolerated.
 */

const fileSchema = z
  .object({
    name: z.string(),
    url: z.string(),
    size: z.number().nullable().optional(),
    sha512: z.string().nullable().optional(),
    arch: z.string().optional(),
    kind: z.string().optional(),
  })
  .loose();

export const releaseSchema = z
  .object({
    version: z.string(),
    date: z.string().optional(),
    notes: z.array(z.string()).optional().default([]),
    files: z
      .object({
        mac: z.array(fileSchema).optional().default([]),
        windows: z.array(fileSchema).optional().default([]),
        linux: z.array(fileSchema).optional().default([]),
      })
      .loose()
      .optional()
      .default({ mac: [], windows: [], linux: [] }),
  })
  .loose();

export const releasesFeedSchema = z
  .object({
    schemaVersion: z.number().optional(),
    updatedAt: z.string().optional(),
    releases: z.array(releaseSchema),
  })
  .loose();

export type ReleaseEntry = z.infer<typeof releaseSchema>;
export type ReleasesFeed = z.infer<typeof releasesFeedSchema>;

/** Parse the JSON text of releases.json; throws a readable error on mismatch. */
export function parseReleasesFeed(text: string): ReleasesFeed {
  const parsed = releasesFeedSchema.parse(JSON.parse(text));
  return {
    ...parsed,
    releases: [...parsed.releases].sort((a, b) => compareVersions(b.version, a.version)),
  };
}

/** The entry for `version` (exact match, leading `v` tolerated), or null. */
export function findRelease(feed: ReleasesFeed, version: string): ReleaseEntry | null {
  const want = version.replace(/^v/, '');
  return feed.releases.find((r) => r.version.replace(/^v/, '') === want) ?? null;
}

/** The GitHub repository releases come from. */
export type ReleaseRepo = { owner: string; repo: string };

/**
 * The repository electron-builder baked into the packaged app
 * (`resources/app-update.yml`) or `dev-app-update.yml` declares for
 * development - read here so notes and installer links name the same releases
 * electron-updater checks. Null when no config is present.
 */
export function readReleaseRepo(configPath: string): ReleaseRepo | null {
  let text: string;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch {
    return null;
  }
  return parseReleaseRepo(text);
}

/** `owner:` / `repo:` of an electron-updater `provider: github` config. */
export function parseReleaseRepo(yamlText: string): ReleaseRepo | null {
  const field = (key: string): string | null =>
    new RegExp(`^${key}:\\s*["']?([A-Za-z0-9._-]+)["']?\\s*(?:#.*)?$`, 'm').exec(yamlText)?.[1] ??
    null;
  if (field('provider') !== 'github') return null;
  const owner = field('owner');
  const repo = field('repo');
  return owner && repo ? { owner, repo } : null;
}

/** Where a version's files are downloaded from. */
export function releaseDownloadBase({ owner, repo }: ReleaseRepo, version: string): string {
  return `https://github.com/${owner}/${repo}/releases/download/v${version}`;
}

/** The release's page: a version's own, or the list of all of them. */
export function releasePage({ owner, repo }: ReleaseRepo, version?: string | null): string {
  const base = `https://github.com/${owner}/${repo}/releases`;
  return version ? `${base}/tag/v${version}` : base;
}
