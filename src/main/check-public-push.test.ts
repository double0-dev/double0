import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isPublicRemote, pushProblems } from '../../scripts/check-public-push.mjs';
import { parseDenylist, tokenHash } from '../../scripts/publish-check.mjs';

// The hook that keeps the former private repository's history from being pushed
// to the public one (scripts/check-public-push.mjs), over real repositories.

const denied = parseDenylist(`sha256:${tokenHash('Wilson')}\n`);
const maintainer = tokenHash('emmaw@example.com');
const ZERO = '0'.repeat(40);
let cwd: string;
let privateRoots: string[];

const git = (args: string[], name = 'double0', email = 'hello@example.com'): string =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 20_000,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: email,
    },
  }).trim();
const commit = (message: string, name?: string, email?: string): string => {
  git(['commit', '-q', '--allow-empty', '-m', message], name, email);
  return git(['rev-parse', 'HEAD']);
};
const push = (sha: string, ref = 'refs/heads/main'): string[] =>
  pushProblems([`${ref} ${sha} ${ref} ${ZERO}`], { cwd, privateRoots, maintainer, denied });

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'public-push-'));
  git(['init', '-q', '-b', 'main']);
  privateRoots = [];
  commit('Public root');
});
afterEach(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));

describe('pushing to the public repository', () => {
  it('lets through what grew out of it', () => {
    expect(push(commit('Add a feature'))).toEqual([]);
  });

  it('refuses a branch or a tag of another history, and a merge that brings it in', () => {
    const ours = commit('Add a feature');
    git(['checkout', '-q', '--orphan', 'private']);
    const old = commit('Private work');
    privateRoots = [old];
    expect(push(old, 'refs/tags/v0.8.12')).toEqual([
      'refs/tags/v0.8.12 holds history that must stay private',
    ]);
    // The public root is an ancestor of this one, and the private work too.
    git(['checkout', '-q', '-B', 'main', ours]);
    git(['merge', '-q', '--allow-unrelated-histories', '-m', 'Merge', 'private']);
    expect(push(git(['rev-parse', 'HEAD']))).toHaveLength(1);
  });

  it('refuses a commit that names somebody, wherever it sits in the push', () => {
    const named = commit('Fix it', 'Emma Wilson');
    const last = commit('Later work');
    const refused = `refs/heads/main: commit ${named.slice(0, 7)} - its author or message is denied`;
    expect(push(last)).toEqual([refused]);
    expect(push(commit('Thanks to Wilson'))).toHaveLength(2);
  });

  it('takes the maintainer’s own name on a commit or a tag, never in a message or a file', () => {
    const sign = ['Emma Wilson', 'emmaw@example.com'] as const;
    expect(push(commit('Fix it', ...sign))).toEqual([]);
    git(['tag', '-a', 'v1', '-m', 'Version 1'], ...sign);
    expect(push(git(['rev-parse', 'v1']), 'refs/tags/v1')).toEqual([]);
    git(['tag', '-a', 'v2', '-m', 'By Wilson'], ...sign);
    expect(push(git(['rev-parse', 'v2']), 'refs/tags/v2')).toHaveLength(1);
    expect(push(commit('Ask Wilson', ...sign))).toHaveLength(1);
  });

  it('refuses what one commit added and the next took out - both are published', () => {
    writeFileSync(join(cwd, 'notes.md'), 'ask Wilson');
    writeFileSync(join(cwd, '.env'), 'X=1');
    git(['add', '-A', '-f']);
    const added = commit('Add notes').slice(0, 7);
    git(['rm', '-q', 'notes.md', '.env']);
    expect(push(commit('Remove notes'))).toEqual([
      `refs/heads/main: commit ${added} - a file name is denied`,
      `refs/heads/main: commit ${added} - what it adds is denied`,
    ]);
  });

  it('looks inside an annotated tag: its author is not the commit’s', () => {
    commit('Add a feature');
    git(['tag', '-a', 'v1', '-m', 'Version 1'], 'Emma Wilson');
    git(['tag', '-a', 'v2', '-m', 'Version 2']);
    expect(push(git(['rev-parse', 'v1']), 'refs/tags/v1')).toEqual([
      "refs/tags/v1: the tag's author or message holds something denied",
    ]);
    expect(push(git(['rev-parse', 'v2']), 'refs/tags/v2')).toEqual([]);
  });

  it('looks only at what the remote does not have yet', () => {
    const published = commit('Fix it', 'Emma Wilson');
    const next = commit('Later work');
    const line = `refs/heads/main ${next} refs/heads/main ${published}`;
    expect(pushProblems([line], { cwd, privateRoots, maintainer, denied })).toEqual([]);
  });

  it('lets a new branch start from what is public, whoever wrote that', () => {
    git(['update-ref', 'refs/remotes/origin/main', commit('Fix it', 'Emma Wilson')]);
    const line = `refs/heads/topic ${commit('Add a feature')} refs/heads/topic ${ZERO}`;
    expect(
      pushProblems([line], { cwd, privateRoots, maintainer, denied, remote: 'origin' }),
    ).toEqual([]);
    // Another remote's branches vouch for nothing.
    expect(
      pushProblems([line], { cwd, privateRoots, maintainer, denied, remote: 'fork' }),
    ).toHaveLength(1);
  });

  it('guards the public repository alone', () => {
    expect(isPublicRemote('git@github.com:double0-dev/double0.git')).toBe(true);
    expect(isPublicRemote('https://github.com/double0-dev/double0')).toBe(true);
    // An ssh alias for another account.
    expect(isPublicRemote('git@github-work:double0-dev/double0.git')).toBe(true);
    expect(isPublicRemote(undefined)).toBe(true);
    expect(isPublicRemote('git@github.com:acme/production-pipeline.git')).toBe(false);
  });

  it('refuses a shallow clone, whose history it cannot tell', () => {
    commit('Add a feature');
    const full = cwd;
    cwd = mkdtempSync(join(tmpdir(), 'public-push-shallow-'));
    try {
      git(['clone', '-q', '--depth', '1', `file://${full}`, '.']);
      expect(push(git(['rev-parse', 'HEAD']))).toHaveLength(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
      cwd = full;
    }
  });

  it('has nothing to say about deleting a ref', () => {
    expect(push(ZERO)).toEqual([]);
  });
});
