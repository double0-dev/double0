import { describe, expect, it } from 'vitest';
import {
  MAX_SIBLING_ENTRIES,
  candidateKey,
  decodeSiblingMemory,
  initialRunOn,
  matchOf,
  normalizeRemote,
  pickSibling,
  rememberPick,
  rememberPlainChoice,
  rememberRunOn,
  runsPlainOn,
  repoFolderOf,
  sameRemote,
  samePath,
  siblingCandidates,
  type FolderOrigin,
  type SiblingProject,
} from './siblings';

/**
 * The one resolver Run on and the handover share: which
 * project on another machine is the same repository. Fixture repo:
 * acme/production-pipeline; host projects live under /home/emmaw.
 */

const ORIGIN = 'git@github.com:acme/production-pipeline.git';

const origin = (path: string, over: Partial<FolderOrigin> = {}): FolderOrigin => ({
  path,
  root: path,
  branch: 'main',
  origin: ORIGIN,
  children: [],
  ...over,
});

describe('origin URLs that name the same repository', () => {
  it('reads ssh, https, scp-like, a port, .git, the host case and a trailing slash as equal', () => {
    const forms = [
      ORIGIN,
      'ssh://git@github.com/acme/production-pipeline.git',
      'ssh://git@github.com:22/acme/production-pipeline',
      'https://github.com/acme/production-pipeline',
      'https://emmaw@GitHub.com/acme/production-pipeline.git/',
      'github.com:acme/production-pipeline',
      'https://github.com/acme/production-pipeline/',
    ];
    for (const f of forms) {
      expect(normalizeRemote(f), f).toBe('github.com/acme/production-pipeline');
      expect(sameRemote(ORIGIN, f), f).toBe(true);
      expect(matchOf(ORIGIN, f), f).toBe('exact');
    }
  });

  /**
   * A self-hosted bare repo is often reached as `host:/srv/git/x.git`. The scp
   * pattern refused a path starting with `/`, so it read as no remote at all and
   * Run on / the handover found no sibling for it (e2e, 2026-10-31).
   */
  it('reads an scp-like origin with an absolute path as its ssh:// form', () => {
    expect(normalizeRemote('git@build-box:/srv/git/acme.git')).toBe('build-box/srv/git/acme');
    expect(
      sameRemote('git@build-box:/srv/git/acme.git', 'ssh://git@build-box/srv/git/acme.git'),
    ).toBe(true);
    expect(
      matchOf('build-box:/home/emmaw/origin.git', 'ssh://build-box:22/home/emmaw/origin'),
    ).toBe('exact');
    expect(repoFolderOf('git@build-box:/srv/git/acme.git')).toBe('acme');
    // Still never a scheme URL read the scp way, nor a Windows drive.
    expect(normalizeRemote('file:///srv/git/acme.git')).toBeNull();
    expect(normalizeRemote('C:/acme/origin.git')).toBeNull();
  });

  it('calls an ssh alias host, or a path differing only in case, a possible match - never exact', () => {
    expect(matchOf(ORIGIN, 'gh-work:acme/production-pipeline.git')).toBe('possible');
    expect(matchOf(ORIGIN, 'git@github.com:Acme/Production-Pipeline.git')).toBe('possible');
    expect(samePath(ORIGIN, 'git@gitlab.com:acme/production-pipeline.git')).toBe(true);
    expect(samePath(ORIGIN, ORIGIN)).toBe(false);
  });

  it('tells another repository and local folders apart', () => {
    expect(matchOf(ORIGIN, 'git@github.com:acme/tools.git')).toBeNull();
    expect(matchOf(ORIGIN, '/srv/git/production-pipeline.git')).toBeNull();
    expect(matchOf(ORIGIN, null)).toBeNull();
    expect(matchOf(null, ORIGIN)).toBeNull();
  });

  it('names the folder a clone takes', () => {
    expect(repoFolderOf(ORIGIN)).toBe('production-pipeline');
    expect(repoFolderOf('https://gitlab.com/acme/sub/tools.git/')).toBe('tools');
    expect(repoFolderOf('/local/path')).toBeNull();
  });
});

describe('siblingCandidates', () => {
  const projects: SiblingProject[] = [
    { id: 'p-acme', name: 'acme', path: '/home/emmaw/acme' },
    { id: 'p-tools', name: 'tools', path: '/home/emmaw/tools' },
    { id: 'p-stacks', name: 'stacks', path: '/home/emmaw/stacks' },
  ];

  it('finds the one project whose origin is the source (ssh vs https)', () => {
    const c = siblingCandidates(ORIGIN, projects, [
      origin('/home/emmaw/acme', { origin: 'https://github.com/acme/production-pipeline' }),
      origin('/home/emmaw/tools', { origin: 'git@github.com:acme/tools.git' }),
    ]);
    expect(c).toEqual([
      expect.objectContaining({
        kind: 'project',
        projectId: 'p-acme',
        repoPath: null,
        repoRoot: '/home/emmaw/acme',
        match: 'exact',
      }),
    ]);
    expect(pickSibling(c, null)).toMatchObject({ projectId: 'p-acme' });
  });

  it('matches a folder-of-repos project through its child checkout and roots there', () => {
    const c = siblingCandidates(ORIGIN, projects, [
      origin('/home/emmaw/stacks', {
        root: null,
        origin: null,
        children: [
          { path: '/home/emmaw/stacks/api', branch: 'main', origin: 'git@github.com:acme/api.git' },
          { path: '/home/emmaw/stacks/pipeline', branch: 'dev', origin: ORIGIN },
        ],
      }),
    ]);
    expect(c).toEqual([
      expect.objectContaining({
        projectId: 'p-stacks',
        repoPath: '/home/emmaw/stacks/pipeline',
        repoRoot: '/home/emmaw/stacks/pipeline',
        branch: 'dev',
        match: 'exact',
      }),
    ]);
  });

  it('never looks into the children of a checkout of another repository', () => {
    const c = siblingCandidates(ORIGIN, projects, [
      origin('/home/emmaw/tools', {
        origin: 'git@github.com:acme/tools.git',
        children: [{ path: '/home/emmaw/tools/vendor', branch: null, origin: ORIGIN }],
      }),
    ]);
    expect(c).toEqual([]);
  });

  it('lists several in order - exact projects, exact folders, then possible - and picks none', () => {
    const c = siblingCandidates(
      ORIGIN,
      projects,
      [
        origin('/home/emmaw/tools', { origin: 'gh-work:acme/production-pipeline' }),
        origin('/home/emmaw/acme'),
        origin('/home/emmaw/stacks', {
          root: null,
          origin: null,
          children: [{ path: '/home/emmaw/stacks/pipeline', branch: 'main', origin: ORIGIN }],
        }),
      ],
      [
        { path: '/home/emmaw/src/acme-review', origin: ORIGIN },
        { path: '/home/emmaw/acme', origin: ORIGIN }, // already the project - left to it
        { path: '/home/emmaw/stacks/pipeline/x', origin: ORIGIN }, // inside a project
        { path: '/home/emmaw/src/other', origin: 'git@github.com:acme/other.git' },
        { path: '/home/emmaw/src/no-origin', origin: null },
      ],
    );
    expect(c.map((x) => [candidateKey(x), x.match])).toEqual([
      ['project:p-acme:', 'exact'],
      ['project:p-stacks:/home/emmaw/stacks/pipeline', 'exact'],
      ['folder:/home/emmaw/src/acme-review', 'exact'],
      ['project:p-tools:', 'possible'],
    ]);
    // Two exact projects: the user chooses.
    expect(pickSibling(c, null)).toBeNull();
    // A remembered pick wins while it is still an exact candidate...
    expect(pickSibling(c, 'p-stacks')).toMatchObject({ projectId: 'p-stacks' });
    // ...and is dropped once it is not (the project went, or only "possible").
    expect(pickSibling(c, 'p-gone')).toBeNull();
    expect(pickSibling(c, 'p-tools')).toBeNull();
  });

  it('never picks a possible match or a found folder by itself', () => {
    const possible = siblingCandidates(ORIGIN, projects, [
      origin('/home/emmaw/acme', { origin: 'gh-work:acme/production-pipeline' }),
    ]);
    expect(possible).toHaveLength(1);
    expect(pickSibling(possible, null)).toBeNull();
    expect(pickSibling(possible, 'p-acme')).toBeNull();
    const found = siblingCandidates(
      ORIGIN,
      [],
      [],
      [{ path: '/home/emmaw/src/acme', origin: ORIGIN }],
    );
    expect(found).toEqual([
      { kind: 'folder', path: '/home/emmaw/src/acme', origin: ORIGIN, match: 'exact' },
    ]);
    expect(pickSibling(found, null)).toBeNull();
  });

  it('answers none without a usable source origin, or with nothing matching', () => {
    expect(siblingCandidates(null, projects, [origin('/home/emmaw/acme')])).toEqual([]);
    expect(siblingCandidates('/srv/git/x.git', projects, [origin('/home/emmaw/acme')])).toEqual([]);
    expect(
      siblingCandidates(ORIGIN, projects, [
        origin('/home/emmaw/acme', { origin: 'git@github.com:acme/other.git' }),
      ]),
    ).toEqual([]);
  });
});

describe('the remembered Run on host and picks (double0-project-siblings)', () => {
  it('remembers a plain terminal per project and host, the repository by default', () => {
    let m = rememberPick(
      rememberRunOn({}, 'p-laptop', 'build-box'),
      'p-laptop',
      'build-box',
      'p-box',
    );
    expect(runsPlainOn(m, 'p-laptop', 'build-box')).toBe(false);
    m = rememberPlainChoice(m, 'p-laptop', 'build-box', true);
    expect(runsPlainOn(m, 'p-laptop', 'build-box')).toBe(true);
    expect(runsPlainOn(m, 'p-laptop', 'staging-box')).toBe(false);
    expect(runsPlainOn(m, 'p-other', 'build-box')).toBe(false);
    // The last host and the picks survive either way, and survive a round trip.
    m = rememberRunOn(m, 'p-laptop', 'build-box');
    expect(decodeSiblingMemory(JSON.stringify(m))['p-laptop']).toEqual({
      lastHost: 'build-box',
      picks: { 'build-box': 'p-box' },
      plainHosts: ['build-box'],
    });
    m = rememberPlainChoice(m, 'p-laptop', 'build-box', false);
    expect(runsPlainOn(m, 'p-laptop', 'build-box')).toBe(false);
    expect(m['p-laptop']).toEqual({ lastHost: 'build-box', picks: { 'build-box': 'p-box' } });
  });

  it('opens on the last Run on host while it is still known, else on This computer', () => {
    let m = rememberRunOn({}, 'p-laptop', 'build-box');
    expect(initialRunOn(m, 'p-laptop', ['build-box'])).toBe('build-box');
    expect(initialRunOn(m, 'p-laptop', ['other-box'])).toBeNull();
    expect(initialRunOn(m, 'p-other', ['build-box'])).toBeNull();
    expect(initialRunOn(m, null, ['build-box'])).toBeNull();
    // Creating on This computer clears it; the picks stay.
    m = rememberPick(m, 'p-laptop', 'build-box', 'p-box');
    m = rememberRunOn(m, 'p-laptop', null);
    expect(initialRunOn(m, 'p-laptop', ['build-box'])).toBeNull();
    expect(m['p-laptop'].picks).toEqual({ 'build-box': 'p-box' });
  });

  it('remembers one pick per host and forgets it on request', () => {
    let m = rememberPick({}, 'p-laptop', 'build-box', 'p-box');
    m = rememberPick(m, 'p-laptop', 'gpu-box', 'p-gpu');
    expect(m['p-laptop'].picks).toEqual({ 'build-box': 'p-box', 'gpu-box': 'p-gpu' });
    m = rememberPick(m, 'p-laptop', 'build-box', null);
    expect(m['p-laptop'].picks).toEqual({ 'gpu-box': 'p-gpu' });
  });

  it('round-trips through storage and reads anything malformed as nothing remembered', () => {
    const m = rememberPick(
      rememberRunOn({}, 'p-laptop', 'build-box'),
      'p-laptop',
      'build-box',
      'p-box',
    );
    expect(decodeSiblingMemory(JSON.stringify(m))).toEqual(m);
    expect(decodeSiblingMemory(null)).toEqual({});
    expect(decodeSiblingMemory('not json')).toEqual({});
    expect(decodeSiblingMemory('[1,2]')).toEqual({});
    expect(
      decodeSiblingMemory(
        JSON.stringify({ a: { lastHost: 5, picks: 'x' }, b: { picks: { h: 'p' } } }),
      ),
    ).toEqual({ a: { picks: {} }, b: { picks: { h: 'p' } } });
  });

  it('keeps at most a bounded number of projects, the oldest written falling off', () => {
    let m = {};
    for (let i = 0; i < MAX_SIBLING_ENTRIES + 5; i++) m = rememberRunOn(m, `p${i}`, 'build-box');
    expect(Object.keys(m)).toHaveLength(MAX_SIBLING_ENTRIES);
    expect(m).not.toHaveProperty('p0');
    expect(m).toHaveProperty(`p${MAX_SIBLING_ENTRIES + 4}`);
  });
});
