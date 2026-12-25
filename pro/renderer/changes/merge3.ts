// Three-way line merge (diff3) for the Changes tool's conflict resolver
// (tested in merge3.test.ts). Aligns base→ours (A) and base→theirs (B) with
// the Myers diff from line-diff.ts, then walks the three documents into
// chunks: `same` regions flow into the output untouched, `auto` regions take
// the one side that changed, `conflict` regions wait for the user's picks.
// Chunks hold index ranges into the A/B line arrays (never copies);
// buildOutput assembles the output document from the chunks plus the user's
// resolutions. Pure and dependency-free.

import { myersOps, type LineOp } from '@renderer/lib/git/line-diff';

export type MergeSide = 'a' | 'b';

export type MergeChunk =
  /** Identical in base, A and B (the side ranges have equal lengths). */
  | { kind: 'same'; aStart: number; aEnd: number; bStart: number; bEnd: number }
  /** Exactly one side changed the region ('both' = both made the same change)
   * - the output takes `origin` without asking. */
  | {
      kind: 'auto';
      origin: MergeSide | 'both';
      aStart: number;
      aEnd: number;
      bStart: number;
      bEnd: number;
    }
  /** Both sides changed the same base region differently. `conflict` is the
   * 0-based ordinal among conflicts (drives the N-of-M navigation). */
  | {
      kind: 'conflict';
      conflict: number;
      aStart: number;
      aEnd: number;
      bStart: number;
      bEnd: number;
    };

/** A document split into lines for merging, remembering how to write it back. */
export type MergeDoc = { lines: string[]; trailingNewline: boolean; eol: '\n' | '\r\n' };

export function splitDoc(text: string): MergeDoc {
  const eol: MergeDoc['eol'] = text.includes('\r\n') ? '\r\n' : '\n';
  if (text === '') return { lines: [], trailingNewline: true, eol };
  const lines = (eol === '\r\n' ? text.replaceAll('\r\n', '\n') : text).split('\n');
  const trailingNewline = lines[lines.length - 1] === '';
  if (trailingNewline) lines.pop();
  return { lines, trailingNewline, eol };
}

export function joinDoc(lines: string[], doc: Pick<MergeDoc, 'eol' | 'trailingNewline'>): string {
  if (lines.length === 0) return '';
  return lines.join(doc.eol) + (doc.trailingNewline ? doc.eol : '');
}

/** base-line → side-line correspondence (-1 = unmatched) from a Myers script. */
function matchMap(ops: LineOp[], baseLen: number): Int32Array {
  const map = new Int32Array(baseLen).fill(-1);
  let i = 0;
  let j = 0;
  for (const op of ops) {
    if (op.type === 'eq') {
      for (let k = 0; k < op.count; k++) map[i + k] = j + k;
      i += op.count;
      j += op.count;
    } else if (op.type === 'del') {
      i += op.count;
    } else {
      j += op.count;
    }
  }
  return map;
}

const eq = (x: string[], y: string[]): boolean =>
  x.length === y.length && x.every((line, k) => line === y[k]);

/**
 * The diff3 walk: emit maximal `same` runs where one base line is matched to
 * the current position on BOTH sides; between them, take everything up to the
 * next such sync point as one region and classify it by which sides differ
 * from base. Degenerate inputs fall out naturally - an empty base (add/add)
 * yields one region spanning both sides, a side that deleted the region an
 * empty range on that side.
 */
export function computeMerge(base: string[], a: string[], b: string[]): MergeChunk[] {
  const mA = matchMap(myersOps(base, a), base.length);
  const mB = matchMap(myersOps(base, b), base.length);
  const chunks: MergeChunk[] = [];
  let conflicts = 0;
  let i = 0;
  let ai = 0;
  let bi = 0;
  while (i < base.length || ai < a.length || bi < b.length) {
    // Stable run: base[i+k] aligned with a[ai+k] and b[bi+k].
    let len = 0;
    while (i + len < base.length && mA[i + len] === ai + len && mB[i + len] === bi + len) len++;
    if (len > 0) {
      chunks.push({ kind: 'same', aStart: ai, aEnd: ai + len, bStart: bi, bEnd: bi + len });
      i += len;
      ai += len;
      bi += len;
      continue;
    }
    // Diff region: up to the next base line matched on both sides (the next
    // possible sync point), or the ends of all three documents.
    let i2 = i;
    while (i2 < base.length && (mA[i2] === -1 || mB[i2] === -1)) i2++;
    const a2 = i2 < base.length ? mA[i2] : a.length;
    const b2 = i2 < base.length ? mB[i2] : b.length;
    const aSlice = a.slice(ai, a2);
    const bSlice = b.slice(bi, b2);
    const baseSlice = base.slice(i, i2);
    const range = { aStart: ai, aEnd: a2, bStart: bi, bEnd: b2 };
    if (eq(aSlice, bSlice)) chunks.push({ kind: 'auto', origin: 'both', ...range });
    else if (eq(aSlice, baseSlice)) chunks.push({ kind: 'auto', origin: 'b', ...range });
    else if (eq(bSlice, baseSlice)) chunks.push({ kind: 'auto', origin: 'a', ...range });
    else chunks.push({ kind: 'conflict', conflict: conflicts++, ...range });
    i = i2;
    ai = a2;
    bi = b2;
  }
  return chunks;
}

// --- resolutions ----------------------------------------------------------------

/** One picked line of a conflict. Picks keep CLICK order - the output appends
 * them as the user builds it. */
export type MergePick = { side: MergeSide; line: number };

/** A conflict's resolution state. `emptyResolved` covers a side with no lines
 * (modify/delete conflicts): taking the deletion picks nothing but still
 * counts as a decision. */
export type MergeResolution = { picks: MergePick[]; emptyResolved: boolean };

export const EMPTY_RESOLUTION: MergeResolution = { picks: [], emptyResolved: false };

export function isResolved(res: MergeResolution | undefined): boolean {
  return res != null && (res.picks.length > 0 || res.emptyResolved);
}

function sideRange(chunk: MergeChunk, side: MergeSide): [number, number] {
  return side === 'a' ? [chunk.aStart, chunk.aEnd] : [chunk.bStart, chunk.bEnd];
}

export function isPicked(res: MergeResolution | undefined, side: MergeSide, line: number): boolean {
  return res?.picks.some((p) => p.side === side && p.line === line) ?? false;
}

/** Toggle one line in/out of a conflict's picks (added picks append). */
export function withPick(res: MergeResolution, side: MergeSide, line: number): MergeResolution {
  return {
    ...res,
    picks: isPicked(res, side, line)
      ? res.picks.filter((p) => !(p.side === side && p.line === line))
      : [...res.picks, { side, line }],
  };
}

/** Check/uncheck a whole side of one conflict (the hunk checkbox): checking
 * re-appends the side's lines in document order; on a side with no lines it
 * records "take the deletion" instead. */
export function withSide(
  res: MergeResolution,
  chunk: MergeChunk,
  side: MergeSide,
  on: boolean,
): MergeResolution {
  const [start, end] = sideRange(chunk, side);
  const kept = res.picks.filter((p) => p.side !== side);
  if (start === end) return { picks: kept, emptyResolved: on };
  if (!on) return { ...res, picks: kept };
  const picks = [...kept];
  for (let line = start; line < end; line++) picks.push({ side, line });
  return { ...res, picks };
}

/** Whether a side is fully taken (drives the hunk and header checkboxes). */
export function sideTaken(
  res: MergeResolution | undefined,
  chunk: MergeChunk,
  side: MergeSide,
): boolean {
  const [start, end] = sideRange(chunk, side);
  if (start === end) return res?.emptyResolved ?? false;
  if (!res || res.picks.length < end - start) return false;
  // One pass over the picks, never isPicked per line: that was O(lines x
  // picks) and froze the merge view on a long conflict.
  const seen = new Set<number>();
  for (const p of res.picks) {
    if (p.side === side && p.line >= start && p.line < end) seen.add(p.line);
  }
  return seen.size === end - start;
}

// --- output ---------------------------------------------------------------------

/** One output-pane row: a merged line (origin drives the side tinting;
 * `side` + `line` locate its source in that side's document, so the output
 * can reuse the side's syntax tokens), or a `gap` standing in for a
 * still-unresolved conflict. */
export type OutputRow =
  | {
      kind: 'line';
      text: string;
      origin: MergeSide | 'both' | null;
      side: MergeSide;
      line: number;
      chunkIndex: number;
    }
  | { kind: 'gap'; conflict: number; chunkIndex: number };

/** One chunk's share of the output: same/auto chunks flow through, a
 * resolved conflict contributes its picks in click order, an unresolved one a
 * single `gap` row. */
export function chunkOutput(
  chunk: MergeChunk,
  chunkIndex: number,
  a: string[],
  b: string[],
  res: MergeResolution | undefined,
): OutputRow[] {
  const rows: OutputRow[] = [];
  if (chunk.kind === 'same') {
    for (let i = chunk.aStart; i < chunk.aEnd; i++)
      rows.push({ kind: 'line', text: a[i], origin: null, side: 'a', line: i, chunkIndex });
  } else if (chunk.kind === 'auto') {
    if (chunk.origin === 'b') {
      for (let i = chunk.bStart; i < chunk.bEnd; i++)
        rows.push({ kind: 'line', text: b[i], origin: 'b', side: 'b', line: i, chunkIndex });
    } else {
      for (let i = chunk.aStart; i < chunk.aEnd; i++)
        rows.push({
          kind: 'line',
          text: a[i],
          origin: chunk.origin,
          side: 'a',
          line: i,
          chunkIndex,
        });
    }
  } else if (res && isResolved(res)) {
    for (const pick of res.picks)
      rows.push({
        kind: 'line',
        text: pick.side === 'a' ? a[pick.line] : b[pick.line],
        origin: pick.side,
        side: pick.side,
        line: pick.line,
        chunkIndex,
      });
  } else {
    rows.push({ kind: 'gap', conflict: chunk.conflict, chunkIndex });
  }
  return rows;
}

/**
 * Assemble the output document from every chunk (see chunkOutput). Gap-free
 * output is ready to be joined and written to disk.
 */
export function buildOutput(
  chunks: MergeChunk[],
  a: string[],
  b: string[],
  resolutions: ReadonlyMap<number, MergeResolution>,
): OutputRow[] {
  return chunks.flatMap((chunk, chunkIndex) =>
    chunkOutput(chunk, chunkIndex, a, b, resolutions.get(chunkIndex)),
  );
}
