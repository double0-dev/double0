import { describe, expect, it } from 'vitest';
import { parseUnifiedDiff } from '@renderer/lib/git/diff';
import { anchorFromRange, anchorLabel, describeAnchorLines, locateAnchor } from './anchor';

const header = 'diff --git a/s.ts b/s.ts\n--- a/s.ts\n+++ b/s.ts\n';

// session.ts, as the design mocks it: two removals, five additions.
const DIFF =
  header +
  `@@ -24,7 +24,10 @@ refreshSession()
   const session = await store.get(sid);
   if (!session) return null;
-  if (session.expiresAt < Date.now()) {
-    await store.delete(sid);
+  const skewMs = config.auth.clockSkewMs;
+  const deadline = session.expiresAt + skewMs;
+  if (deadline < Date.now()) {
+    await store.delete(sid);
+    metrics.count('session.expired');
     return null;
   }
   return session;
`;

describe('anchorFromRange', () => {
  it('copies the lines, in either selection order', () => {
    const hunk = parseUnifiedDiff(DIFF).hunks[0];
    const down = anchorFromRange('s.ts', 'head', hunk, 4, 5);
    const up = anchorFromRange('s.ts', 'head', hunk, 5, 4);
    expect(up).toEqual(down);
    expect(down.lines.map((l) => l.text)).toEqual([
      '  const skewMs = config.auth.clockSkewMs;',
      '  const deadline = session.expiresAt + skewMs;',
    ]);
    // A copy, not the parsed row objects - a re-parse must not change it.
    expect(down.lines[0]).not.toBe(hunk.lines[4]);
  });
});

describe('locateAnchor', () => {
  it('finds the lines again after the agent shifts them down', () => {
    const anchor = anchorFromRange('s.ts', 'head', parseUnifiedDiff(DIFF).hunks[0], 4, 5);
    // Two lines inserted above the hunk: same lines, new numbers, fresh objects.
    const moved = parseUnifiedDiff(DIFF.replace('@@ -24,7 +24,10 @@', '@@ -24,7 +26,10 @@'));
    expect(locateAnchor(anchor, moved)).toEqual({ hunk: 0, from: 4, to: 5 });
  });

  it('breaks a tie between repeated lines by kind', () => {
    // A comment on an added `}`: another `}` the same distance away that is
    // only context must not take it (review, 2026-10-06).
    const anchor = {
      path: 's.ts',
      base: 'head' as const,
      lines: [{ kind: 'add' as const, oldNo: null, newNo: 10, text: '}' }],
    };
    const parsed = {
      hunks: [
        {
          lines: [
            { kind: 'context' as const, oldNo: 8, newNo: 9, text: '}' },
            { kind: 'context' as const, oldNo: 9, newNo: 10, text: 'x' },
            { kind: 'add' as const, oldNo: null, newNo: 11, text: '}' },
          ],
        },
      ],
    } as unknown as Parameters<typeof locateAnchor>[1];
    expect(locateAnchor(anchor, parsed)).toEqual({ hunk: 0, from: 2, to: 2 });
  });

  it('is null once the commented lines are gone (the comment is outdated)', () => {
    const anchor = anchorFromRange('s.ts', 'head', parseUnifiedDiff(DIFF).hunks[0], 4, 4);
    const rewritten = parseUnifiedDiff(DIFF.replace('clockSkewMs', 'skew'));
    expect(locateAnchor(anchor, rewritten)).toBeNull();
    expect(locateAnchor(anchor, null)).toBeNull();
  });

  it('matches a staged line that the unstaged diff shows as context', () => {
    // The drawer saw `+ const x = 1;`; once staged, worktree-vs-index shows it
    // as an unchanged line - still the line the comment is about.
    const anchor = anchorFromRange(
      's.ts',
      'head',
      parseUnifiedDiff(header + '@@ -1,1 +1,2 @@\n a\n+const x = 1;\n').hunks[0],
      1,
      1,
    );
    const unstaged = parseUnifiedDiff(header + '@@ -1,2 +1,3 @@\n a\n const x = 1;\n+b\n');
    expect(locateAnchor(anchor, unstaged)).toEqual({ hunk: 0, from: 1, to: 1 });
  });

  it('picks the repeated line closest to where the comment was written', () => {
    const diff = parseUnifiedDiff(
      header + '@@ -1,2 +1,3 @@\n }\n+x\n }\n@@ -40,2 +41,3 @@\n }\n+y\n }\n',
    );
    const anchor = anchorFromRange('s.ts', 'head', diff.hunks[1], 2, 2); // `}` at new 43
    expect(locateAnchor(anchor, diff)).toEqual({ hunk: 1, from: 2, to: 2 });
  });
});

describe('describeAnchorLines / anchorLabel', () => {
  const hunk = parseUnifiedDiff(DIFF).hunks[0];
  it('names added, removed and mixed selections by the right numbers', () => {
    expect(describeAnchorLines(anchorFromRange('s', 'head', hunk, 4, 5))).toBe('new lines 26-27');
    expect(describeAnchorLines(anchorFromRange('s', 'head', hunk, 2, 3))).toBe(
      'removed lines 26-27',
    );
    expect(describeAnchorLines(anchorFromRange('s', 'head', hunk, 8, 8))).toBe('new line 30');
    // context + removal + addition: numbered in the new file
    expect(describeAnchorLines(anchorFromRange('s', 'head', hunk, 1, 4))).toBe('lines 25-26');
  });

  it('labels a card with an en-dash range and no new/removed', () => {
    expect(anchorLabel(anchorFromRange('s', 'head', hunk, 4, 5))).toBe('Lines 26–27');
    expect(anchorLabel(anchorFromRange('s', 'head', hunk, 2, 2))).toBe('Line 26');
  });
});
