import { describe, expect, it } from 'vitest';
import {
  HUNK_LINES,
  cutHunk,
  isBody,
  isThreadId,
  mapGithubThreads,
  mapGitlabThreads,
  tailHunk,
} from './threads';

describe('mapGithubThreads', () => {
  const data = {
    repository: {
      pullRequest: {
        reviewThreads: {
          nodes: [
            {
              id: 'PRRT_kwDO1',
              isResolved: false,
              isOutdated: false,
              path: 'src/export.ts',
              line: 14,
              startLine: 12,
              comments: {
                nodes: [
                  {
                    id: 'C1',
                    body: 'Handle an empty list here.',
                    createdAt: '2026-11-20T10:00:00Z',
                    diffHunk: '@@ -10,3 +10,5 @@\n context\n+export function exportAll() {',
                    author: { login: 'jamesc' },
                  },
                  { id: 'C2', body: 'Done?', createdAt: '2026-11-21T10:00:00Z', author: null },
                ],
              },
            },
            {
              id: 'PRRT_kwDO2',
              isResolved: true,
              isOutdated: true,
              path: 'src/app.ts',
              line: null,
              originalLine: 3,
              comments: { nodes: [{ id: 'C3', body: 'Nit', author: { login: 'jamesc' } }] },
            },
          ],
        },
        comments: {
          nodes: [{ id: 'IC_1', body: 'Looks good overall.', author: { login: 'emmaw' } }],
        },
      },
    },
  };

  it('reads review threads with their place, state, hunk and comments', () => {
    const [open, done, general] = mapGithubThreads(data);
    expect(open).toEqual({
      id: 'PRRT_kwDO1',
      kind: 'review',
      path: 'src/export.ts',
      line: 14,
      startLine: 12,
      resolved: false,
      outdated: false,
      hunk: '@@ -10,3 +10,5 @@\n context\n+export function exportAll() {',
      comments: [
        {
          id: 'C1',
          author: 'jamesc',
          body: 'Handle an empty list here.',
          createdAt: '2026-11-20T10:00:00Z',
        },
        // A deleted account reads as GitHub shows it.
        { id: 'C2', author: 'ghost', body: 'Done?', createdAt: '2026-11-21T10:00:00Z' },
      ],
    });
    // An outdated thread keeps its original line.
    expect(done).toMatchObject({ resolved: true, outdated: true, line: 3 });
    expect(general).toMatchObject({ kind: 'general', path: null, comments: [{ author: 'emmaw' }] });
  });

  it('reads nothing from an answer without a pull request', () => {
    expect(mapGithubThreads(null)).toEqual([]);
    expect(mapGithubThreads({ repository: { pullRequest: null } })).toEqual([]);
  });
});

describe('mapGitlabThreads', () => {
  const SHA = 'f'.repeat(40);
  it('reads positioned discussions as review threads and drops system notes', () => {
    const [review, general] = mapGitlabThreads([
      {
        id: SHA,
        individual_note: false,
        notes: [
          {
            id: 1,
            body: 'Handle an empty list here.',
            author: { username: 'jamesc' },
            created_at: '2026-11-20T10:00:00Z',
            resolvable: true,
            resolved: false,
            position: { new_path: 'src/export.ts', new_line: 14 },
          },
          { id: 2, body: 'added 1 commit', system: true },
        ],
      },
      {
        id: 'e'.repeat(40),
        individual_note: true,
        notes: [{ id: 3, body: 'Looks good.', author: { username: 'emmaw' }, resolvable: false }],
      },
      { id: 'd'.repeat(40), notes: [{ id: 4, body: 'approved this merge request', system: true }] },
    ]);
    expect(review).toMatchObject({
      id: SHA,
      kind: 'review',
      path: 'src/export.ts',
      line: 14,
      resolved: false,
      hunk: null,
    });
    expect(review.comments).toHaveLength(1);
    expect(general).toMatchObject({ kind: 'general', comments: [{ id: '3', author: 'emmaw' }] });
  });

  it('reads a thread as resolved only when every resolvable note is', () => {
    const [t] = mapGitlabThreads([
      {
        id: 'a'.repeat(40),
        notes: [
          {
            id: 1,
            body: 'x',
            resolvable: true,
            resolved: true,
            position: { new_path: 'a', new_line: 1 },
          },
          { id: 2, body: 'y', resolvable: true, resolved: false },
        ],
      },
    ]);
    expect(t.resolved).toBe(false);
  });
});

describe('the checks', () => {
  it('keeps the end of a long hunk, with its header', () => {
    const hunk = ['@@ -1 +1,30 @@', ...Array.from({ length: 30 }, (_, i) => `+line ${i}`)].join(
      '\n',
    );
    const kept = tailHunk(hunk)!.split('\n');
    // The header names where the kept lines start: line numbers stay right.
    expect(kept[0]).toBe('@@ -1,0 +19,12 @@');
    expect(kept).toHaveLength(HUNK_LINES + 1);
    expect(kept.at(-1)).toBe('+line 29');
  });

  it('takes only the thread ids each provider issues', () => {
    expect(isThreadId('github', 'PRRT_kwDOAbc-1=')).toBe(true);
    expect(isThreadId('github', '../../etc')).toBe(false);
    expect(isThreadId('gitlab', 'a'.repeat(40))).toBe(true);
    expect(isThreadId('gitlab', 'PRRT_kwDO1')).toBe(false);
    expect(isThreadId('gitlab', `${'a'.repeat(40)}/notes`)).toBe(false);
  });

  it('takes a comment with something in it, within the cap', () => {
    expect(isBody('Looks good.')).toBe(true);
    expect(isBody('   ')).toBe(false);
    expect(isBody('x'.repeat(64 * 1024 + 1))).toBe(false);
    expect(isBody(7)).toBe(false);
  });
});

describe('cutHunk', () => {
  const diff = [
    '@@ -1,3 +1,4 @@',
    ' import { a } from "./a";',
    '-const old = 1;',
    '+const next = 2;',
    '+const more = 3;',
    ' export { a };',
    '@@ -20,2 +21,2 @@',
    ' function f() {',
    '-  return 1;',
    '+  return 2;',
  ].join('\n');

  it('cuts the hunk holding a new-side line, up to it', () => {
    expect(cutHunk(diff, 3)).toBe(
      [
        '@@ -1,3 +1,4 @@',
        ' import { a } from "./a";',
        '-const old = 1;',
        '+const next = 2;',
        '+const more = 3;',
      ].join('\n'),
    );
    expect(cutHunk(diff, 22)).toBe(
      ['@@ -20,2 +21,2 @@', ' function f() {', '-  return 1;', '+  return 2;'].join('\n'),
    );
  });

  it('counts a removed line on the old side', () => {
    expect(cutHunk(diff, 2, 'old')).toBe(
      ['@@ -1,3 +1,4 @@', ' import { a } from "./a";', '-const old = 1;'].join('\n'),
    );
  });

  it('finds nothing for a line outside every hunk', () => {
    expect(cutHunk(diff, 99)).toBeNull();
  });

  it('marks a GitLab thread on a removed line as the old side', () => {
    const [t] = mapGitlabThreads([
      {
        id: 'c'.repeat(40),
        notes: [
          {
            id: 1,
            body: 'Why remove it?',
            resolvable: true,
            position: { old_path: 'a.ts', new_path: 'a.ts', old_line: 2, new_line: null },
          },
        ],
      },
    ]);
    expect(t).toMatchObject({ line: 2, side: 'old' });
  });
});
