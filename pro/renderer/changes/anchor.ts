// Where a diff comment sits. Pure.
//
// A comment is anchored to a copy of the lines it was written on, never to row
// objects or indices: both diff surfaces re-parse on every repo tick while the
// agent edits the file, and the drawer (worktree vs HEAD) and the Changes tool
// (worktree vs index, index vs HEAD, a commit) number the same file
// differently. The copy is what lets a comment find its lines again in any of
// them - or say it is outdated.

import type { DiffHunk, DiffLine, ParsedDiff } from '@renderer/lib/git/diff';

/**
 * Which comparison a diff shows: `head` = worktree vs HEAD (the session
 * changes drawer), `unstaged` = worktree vs index, `staged` = index vs HEAD,
 * `commit:<sha>` = one commit's (or merge request's) change.
 */
export type ReviewBase = 'head' | 'unstaged' | 'staged' | `commit:${string}`;

export type AnchorLine = Pick<DiffLine, 'kind' | 'oldNo' | 'newNo' | 'text'>;

export type ReviewAnchor = {
  /** Repo-relative path, as the diff names it. */
  path: string;
  base: ReviewBase;
  /** The commented lines, in diff order (never empty). */
  lines: AnchorLine[];
};

/** Where an anchor's lines sit in a parsed diff: hunk index + line index range (inclusive). */
export type AnchorLocation = { hunk: number; from: number; to: number };

/** Copy hunk lines `from..to` (inclusive, either order) into an anchor. */
export function anchorFromRange(
  path: string,
  base: ReviewBase,
  hunk: DiffHunk,
  from: number,
  to: number,
): ReviewAnchor {
  const lo = Math.max(0, Math.min(from, to));
  const hi = Math.min(hunk.lines.length - 1, Math.max(from, to));
  const lines = hunk.lines
    .slice(lo, hi + 1)
    .map(({ kind, oldNo, newNo, text }) => ({ kind, oldNo, newNo, text }));
  return { path, base, lines };
}

/** The number a line is known by: the new one, or the old one for a removal. */
function lineNo(line: AnchorLine): number {
  return line.newNo ?? line.oldNo ?? 0;
}

/**
 * Find the anchor's lines in `parsed`: the same texts, contiguous, inside one
 * hunk. Kinds are not compared - a line the drawer shows as added is context
 * in the unstaged diff once it is staged, and it is still the line the
 * comment is about. Several matches (repeated lines like `}`) resolve to the
 * one closest to where the comment was written, the same kind winning a tie.
 * Null = the lines are gone.
 */
export function locateAnchor(
  anchor: ReviewAnchor,
  parsed: ParsedDiff | null,
): AnchorLocation | null {
  if (!parsed || anchor.lines.length === 0) return null;
  const want = anchor.lines;
  const wantNo = lineNo(want[0]);
  let best: AnchorLocation | null = null;
  let bestDistance = Infinity;
  parsed.hunks.forEach((hunk, h) => {
    const lines = hunk.lines;
    for (let i = 0; i + want.length <= lines.length; i++) {
      let match = true;
      for (let k = 0; k < want.length; k++) {
        if (lines[i + k].text !== want[k].text) {
          match = false;
          break;
        }
      }
      if (!match) continue;
      // Equally close candidates (a repeated `}`) prefer the one whose lines
      // are still the same kind - kinds alone never rule a match out.
      let kindMisses = 0;
      for (let k = 0; k < want.length; k++) if (lines[i + k].kind !== want[k].kind) kindMisses++;
      const distance = Math.abs(lineNo(lines[i]) - wantNo) + kindMisses * 0.25;
      if (distance < bestDistance) {
        best = { hunk: h, from: i, to: i + want.length - 1 };
        bestDistance = distance;
      }
    }
  });
  return best;
}

/** First and last number of the lines on one side, or null when none are on it. */
function span(lines: AnchorLine[], side: 'oldNo' | 'newNo'): [number, number] | null {
  const nos = lines.map((l) => l[side]).filter((n): n is number => n != null);
  return nos.length ? [nos[0], nos[nos.length - 1]] : null;
}

function range([a, b]: [number, number], dash: string): string {
  return a === b ? String(a) : `${a}${dash}${b}`;
}

/**
 * The lines in words, for the composer title and the agent's prompt:
 * `new lines 26-27`, `removed line 30`, `lines 12-15` (a mix, numbered in the
 * new file). `dash` is `–` on screen (a numeric range) and `-` in the prompt.
 */
export function describeAnchorLines(anchor: ReviewAnchor, dash = '-'): string {
  const { lines } = anchor;
  const plural = (s: [number, number]): string => (s[0] === s[1] ? 'line' : 'lines');
  if (lines.every((l) => l.kind === 'del')) {
    const s = span(lines, 'oldNo') ?? [0, 0];
    return `removed ${plural(s)} ${range(s, dash)}`;
  }
  const s = span(lines, 'newNo') ?? [0, 0];
  const adds = lines.every((l) => l.kind === 'add');
  return `${adds ? 'new ' : ''}${plural(s)} ${range(s, dash)}`;
}

/** The short on-screen label of a comment card: `Line 30`, `Lines 26–27`. */
export function anchorLabel(anchor: ReviewAnchor): string {
  const text = describeAnchorLines(anchor, '–').replace(/^(new|removed) /, '');
  return text[0].toUpperCase() + text.slice(1);
}
