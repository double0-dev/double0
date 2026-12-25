import { describe, expect, it } from 'vitest';
import {
  buildOutput,
  computeMerge,
  EMPTY_RESOLUTION,
  isResolved,
  joinDoc,
  sideTaken,
  splitDoc,
  withPick,
  withSide,
  type MergeChunk,
  type MergeResolution,
} from './merge3';

/** Output text of resolved rows, for end-to-end assertions. */
function outputText(
  chunks: MergeChunk[],
  a: string[],
  b: string[],
  resolutions: Map<number, MergeResolution> = new Map(),
): string[] {
  return buildOutput(chunks, a, b, resolutions).map((row) =>
    row.kind === 'line' ? row.text : `<gap ${row.conflict}>`,
  );
}

describe('splitDoc / joinDoc', () => {
  it('splits and rejoins with a trailing newline', () => {
    const doc = splitDoc('a\nb\n');
    expect(doc.lines).toEqual(['a', 'b']);
    expect(doc.trailingNewline).toBe(true);
    expect(joinDoc(doc.lines, doc)).toBe('a\nb\n');
  });

  it('preserves a missing final newline', () => {
    const doc = splitDoc('a\nb');
    expect(doc.trailingNewline).toBe(false);
    expect(joinDoc(doc.lines, doc)).toBe('a\nb');
  });

  it('handles CRLF documents', () => {
    const doc = splitDoc('a\r\nb\r\n');
    expect(doc.lines).toEqual(['a', 'b']);
    expect(doc.eol).toBe('\r\n');
    expect(joinDoc(doc.lines, doc)).toBe('a\r\nb\r\n');
  });

  it('treats empty text as an empty document', () => {
    const doc = splitDoc('');
    expect(doc.lines).toEqual([]);
    expect(joinDoc(doc.lines, doc)).toBe('');
  });
});

describe('computeMerge', () => {
  it('identical documents collapse to one same chunk', () => {
    const lines = ['a', 'b', 'c'];
    expect(computeMerge(lines, lines, lines)).toEqual([
      { kind: 'same', aStart: 0, aEnd: 3, bStart: 0, bEnd: 3 },
    ]);
  });

  it('auto-merges a change made on one side only', () => {
    const base = ['a', 'b', 'c'];
    const a = ['a', 'X', 'c'];
    const chunks = computeMerge(base, a, base);
    expect(chunks).toEqual([
      { kind: 'same', aStart: 0, aEnd: 1, bStart: 0, bEnd: 1 },
      { kind: 'auto', origin: 'a', aStart: 1, aEnd: 2, bStart: 1, bEnd: 2 },
      { kind: 'same', aStart: 2, aEnd: 3, bStart: 2, bEnd: 3 },
    ]);
    expect(outputText(chunks, a, base)).toEqual(['a', 'X', 'c']);
  });

  it('auto-merges non-overlapping changes from both sides', () => {
    const base = ['a', 'b', 'c', 'd', 'e'];
    const a = ['a', 'B', 'c', 'd', 'e'];
    const b = ['a', 'b', 'c', 'D', 'e'];
    const chunks = computeMerge(base, a, b);
    expect(chunks.map((c) => c.kind)).toEqual(['same', 'auto', 'same', 'auto', 'same']);
    expect(outputText(chunks, a, b)).toEqual(['a', 'B', 'c', 'D', 'e']);
  });

  it('takes one copy when both sides made the same change', () => {
    const base = ['a', 'b', 'c'];
    const both = ['a', 'X', 'c'];
    const chunks = computeMerge(base, both, both);
    expect(chunks[1]).toMatchObject({ kind: 'auto', origin: 'both' });
    expect(outputText(chunks, both, both)).toEqual(['a', 'X', 'c']);
  });

  it('conflicts when both sides change the same region differently', () => {
    const base = ['a', 'b', 'c'];
    const a = ['a', 'X', 'c'];
    const b = ['a', 'Y', 'Z', 'c'];
    const chunks = computeMerge(base, a, b);
    expect(chunks).toEqual([
      { kind: 'same', aStart: 0, aEnd: 1, bStart: 0, bEnd: 1 },
      { kind: 'conflict', conflict: 0, aStart: 1, aEnd: 2, bStart: 1, bEnd: 3 },
      { kind: 'same', aStart: 2, aEnd: 3, bStart: 3, bEnd: 4 },
    ]);
    expect(outputText(chunks, a, b)).toEqual(['a', '<gap 0>', 'c']);
  });

  it('conflicts on competing insertions at the same point', () => {
    const base = ['a', 'b'];
    const a = ['a', 'N', 'b'];
    const b = ['a', 'M', 'b'];
    const chunks = computeMerge(base, a, b);
    expect(chunks[1]).toMatchObject({
      kind: 'conflict',
      aStart: 1,
      aEnd: 2,
      bStart: 1,
      bEnd: 2,
    });
  });

  it('conflicts a deletion against a competing modification', () => {
    const base = ['a', 'b', 'c'];
    const a = ['a', 'c']; // deleted b
    const b = ['a', 'B', 'c']; // modified b
    const chunks = computeMerge(base, a, b);
    expect(chunks[1]).toMatchObject({ kind: 'conflict', aStart: 1, aEnd: 1, bStart: 1, bEnd: 2 });
  });

  it('auto-merges a deletion nobody else touched', () => {
    const base = ['a', 'b', 'c'];
    const a = ['a', 'c'];
    const chunks = computeMerge(base, a, base);
    expect(chunks[1]).toMatchObject({ kind: 'auto', origin: 'a', aStart: 1, aEnd: 1 });
    expect(outputText(chunks, a, base)).toEqual(['a', 'c']);
  });

  it('add/add with no base: identical content auto-merges, different conflicts', () => {
    expect(computeMerge([], ['x'], ['x'])).toEqual([
      { kind: 'auto', origin: 'both', aStart: 0, aEnd: 1, bStart: 0, bEnd: 1 },
    ]);
    expect(computeMerge([], ['x'], ['y'])).toEqual([
      { kind: 'conflict', conflict: 0, aStart: 0, aEnd: 1, bStart: 0, bEnd: 1 },
    ]);
  });

  it('handles a side that deleted the whole file', () => {
    const base = ['a', 'b'];
    const chunks = computeMerge(base, [], ['a', 'B']);
    expect(chunks).toEqual([
      { kind: 'conflict', conflict: 0, aStart: 0, aEnd: 0, bStart: 0, bEnd: 2 },
    ]);
  });

  it('numbers conflicts in order', () => {
    const base = ['a', 'b', 'c', 'd', 'e'];
    const a = ['a', 'X', 'c', 'Y', 'e'];
    const b = ['a', 'P', 'c', 'Q', 'e'];
    const conflicts = computeMerge(base, a, b).filter((c) => c.kind === 'conflict');
    expect(conflicts.map((c) => c.conflict)).toEqual([0, 1]);
  });

  it('chunk ranges tile both documents completely', () => {
    const base = ['a', 'b', 'c', 'd'];
    const a = ['a', 'X', 'd', 'e'];
    const b = ['0', 'a', 'b', 'd'];
    const chunks = computeMerge(base, a, b);
    let ai = 0;
    let bi = 0;
    for (const chunk of chunks) {
      expect(chunk.aStart).toBe(ai);
      expect(chunk.bStart).toBe(bi);
      ai = chunk.aEnd;
      bi = chunk.bEnd;
    }
    expect(ai).toBe(a.length);
    expect(bi).toBe(b.length);
  });
});

describe('resolutions', () => {
  const base = ['a', 'b', 'c'];
  const a = ['a', 'A1', 'A2', 'c'];
  const b = ['a', 'B1', 'c'];
  const chunks = computeMerge(base, a, b);
  const conflict = chunks[1];

  it('withSide takes a whole side and sideTaken reflects it', () => {
    const res = withSide(EMPTY_RESOLUTION, conflict, 'a', true);
    expect(res.picks).toEqual([
      { side: 'a', line: 1 },
      { side: 'a', line: 2 },
    ]);
    expect(sideTaken(res, conflict, 'a')).toBe(true);
    expect(sideTaken(res, conflict, 'b')).toBe(false);
    expect(isResolved(res)).toBe(true);
  });

  it('withSide keeps the other side and appends in check order', () => {
    const bFirst = withSide(withSide(EMPTY_RESOLUTION, conflict, 'b', true), conflict, 'a', true);
    expect(bFirst.picks.map((p) => p.side)).toEqual(['b', 'a', 'a']);
    const off = withSide(bFirst, conflict, 'b', false);
    expect(off.picks.map((p) => p.side)).toEqual(['a', 'a']);
  });

  it('withPick toggles single lines in click order', () => {
    let res = withPick(EMPTY_RESOLUTION, 'b', 1);
    res = withPick(res, 'a', 2);
    expect(res.picks).toEqual([
      { side: 'b', line: 1 },
      { side: 'a', line: 2 },
    ]);
    res = withPick(res, 'b', 1);
    expect(res.picks).toEqual([{ side: 'a', line: 2 }]);
    expect(sideTaken(res, conflict, 'a')).toBe(false);
  });

  it('sideTaken counts only this side and this range, in any click order', () => {
    // Enough picks in total but one of them from the other side: not taken.
    const mixed: MergeResolution = {
      picks: [
        { side: 'a', line: 1 },
        { side: 'b', line: 1 },
      ],
      emptyResolved: false,
    };
    expect(sideTaken(mixed, conflict, 'a')).toBe(false);
    // Reverse click order still takes the whole side.
    const reversed = withPick(withPick(EMPTY_RESOLUTION, 'a', 2), 'a', 1);
    expect(sideTaken(reversed, conflict, 'a')).toBe(true);
  });

  it('sideTaken stays linear on a long conflict', () => {
    // It used to call isPicked per line (lines x picks) and the merge view
    // ran it on every row: a few thousand lines froze the window on a pick.
    const n = 40_000;
    const big: MergeChunk = {
      kind: 'conflict',
      conflict: 0,
      aStart: 0,
      aEnd: n,
      bStart: 0,
      bEnd: n,
    };
    const res = withSide(EMPTY_RESOLUTION, big, 'a', true);
    const t0 = performance.now();
    expect(sideTaken(res, big, 'a')).toBe(true);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  it('an empty side resolves as "take the deletion"', () => {
    const delChunks = computeMerge(base, ['a', 'c'], ['a', 'B', 'c']);
    const delConflict = delChunks[1];
    expect(delConflict.kind).toBe('conflict');
    const res = withSide(EMPTY_RESOLUTION, delConflict, 'a', true);
    expect(res.picks).toEqual([]);
    expect(res.emptyResolved).toBe(true);
    expect(isResolved(res)).toBe(true);
    expect(sideTaken(res, delConflict, 'a')).toBe(true);
    expect(outputText(delChunks, ['a', 'c'], ['a', 'B', 'c'], new Map([[1, res]]))).toEqual([
      'a',
      'c',
    ]);
    expect(isResolved(withSide(res, delConflict, 'a', false))).toBe(false);
  });
});

describe('buildOutput', () => {
  const base = ['a', 'b', 'c'];
  const a = ['a', 'A1', 'A2', 'c'];
  const b = ['a', 'B1', 'c'];
  const chunks = computeMerge(base, a, b);

  it('emits a gap per unresolved conflict', () => {
    const rows = buildOutput(chunks, a, b, new Map());
    expect(rows.map((r) => r.kind)).toEqual(['line', 'gap', 'line']);
  });

  it('emits picks in click order with their origins', () => {
    let res = withPick(EMPTY_RESOLUTION, 'b', 1);
    res = withPick(res, 'a', 1);
    const rows = buildOutput(chunks, a, b, new Map([[1, res]]));
    expect(rows).toEqual([
      { kind: 'line', text: 'a', origin: null, side: 'a', line: 0, chunkIndex: 0 },
      { kind: 'line', text: 'B1', origin: 'b', side: 'b', line: 1, chunkIndex: 1 },
      { kind: 'line', text: 'A1', origin: 'a', side: 'a', line: 1, chunkIndex: 1 },
      { kind: 'line', text: 'c', origin: null, side: 'a', line: 3, chunkIndex: 2 },
    ]);
  });

  it('points every row at its source line so the output can reuse side tokens', () => {
    // Same-length duplicate text on both sides is the trap: the output must
    // cite the side + index it actually copied from, not the first line that
    // happens to match, or the merge view would color a row from the wrong
    // document.
    const base2 = ['x', 'keep', 'y'];
    const a2 = ['x', 'keep', 'y'];
    const b2 = ['x', 'new', 'keep', 'y'];
    const chunks2 = computeMerge(base2, a2, b2);
    const rows = buildOutput(chunks2, a2, b2, new Map());
    for (const row of rows) {
      expect(row.kind).toBe('line');
      if (row.kind !== 'line') continue;
      expect((row.side === 'a' ? a2 : b2)[row.line]).toBe(row.text);
    }
    // The line B introduced is cited from B; `keep` (present on both sides,
    // but at different indexes) and the rest of the untouched text from A.
    expect(rows.map((r) => (r.kind === 'line' ? `${r.side}${r.line}` : 'gap'))).toEqual([
      'a0',
      'b1',
      'a1',
      'a2',
    ]);
  });

  it('takes both sides whole in check order', () => {
    const res = withSide(withSide(EMPTY_RESOLUTION, chunks[1], 'a', true), chunks[1], 'b', true);
    expect(outputText(chunks, a, b, new Map([[1, res]]))).toEqual(['a', 'A1', 'A2', 'B1', 'c']);
  });
});
