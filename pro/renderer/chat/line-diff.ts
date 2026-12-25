/**
 * Line diff for the inline diffs in chat tool cards (an ACP `diff` block
 * carries the whole old and new text of a file, not a patch). LCS over lines,
 * folded into hunks with context like `git diff`. Pure, for tests.
 *
 * Quadratic in the line counts, so a pair of huge files skips the alignment
 * (`tooLarge`) and shows as whole-file replace - the chat card is a preview;
 * the full diff opens in the editor.
 */
export type DiffLine = {
  kind: 'context' | 'add' | 'del';
  text: string;
  /** 1-based line numbers in the old / new text (absent on the side the line is not in). */
  oldNo?: number;
  newNo?: number;
};

export type DiffHunk = { lines: DiffLine[] };

export type LineDiff = {
  hunks: DiffHunk[];
  added: number;
  removed: number;
  tooLarge: boolean;
};

const MAX_CELLS = 2_000_000;

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  // A trailing newline is the end of the last line, not an extra empty one.
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Every line of both texts, in order, marked as kept / added / removed. */
function align(a: string[], b: string[]): DiffLine[] | null {
  // Common prefix / suffix first: an edit usually touches a few lines.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  if (midA.length * midB.length > MAX_CELLS) return null;

  // LCS table over the changed middle.
  const n = midA.length;
  const m = midB.length;
  const table: Uint32Array[] = [];
  for (let i = 0; i <= n; i++) table.push(new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i][j] =
        midA[i] === midB[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }

  const out: DiffLine[] = [];
  for (let k = 0; k < start; k++)
    out.push({ kind: 'context', text: a[k], oldNo: k + 1, newNo: k + 1 });
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && midA[i] === midB[j]) {
      out.push({ kind: 'context', text: midA[i], oldNo: start + i + 1, newNo: start + j + 1 });
      i++;
      j++;
    } else if (i < n && (j === m || table[i + 1][j] >= table[i][j + 1])) {
      // Removals before additions on a tie, as git prints them.
      out.push({ kind: 'del', text: midA[i], oldNo: start + i + 1 });
      i++;
    } else {
      out.push({ kind: 'add', text: midB[j], newNo: start + j + 1 });
      j++;
    }
  }
  for (let k = 0; k < a.length - endA; k++) {
    out.push({
      kind: 'context',
      text: a[endA + k],
      oldNo: endA + k + 1,
      newNo: endB + k + 1,
    });
  }
  return out;
}

/** Fold aligned lines into hunks: each change with `context` unchanged lines around it. */
function toHunks(lines: DiffLine[], context: number): DiffHunk[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((line, idx) => {
    if (line.kind === 'context') return;
    for (let k = Math.max(0, idx - context); k <= Math.min(lines.length - 1, idx + context); k++) {
      keep[k] = true;
    }
  });
  const hunks: DiffHunk[] = [];
  let current: DiffLine[] | null = null;
  lines.forEach((line, idx) => {
    if (!keep[idx]) {
      current = null;
      return;
    }
    if (!current) {
      current = [];
      hunks.push({ lines: current });
    }
    current.push(line);
  });
  return hunks;
}

export function lineDiff(oldText: string, newText: string, context = 3): LineDiff {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const aligned = align(a, b);
  if (!aligned) {
    const lines: DiffLine[] = [
      ...a.map((text, k): DiffLine => ({ kind: 'del', text, oldNo: k + 1 })),
      ...b.map((text, k): DiffLine => ({ kind: 'add', text, newNo: k + 1 })),
    ];
    return { hunks: [{ lines }], added: b.length, removed: a.length, tooLarge: true };
  }
  return {
    hunks: toHunks(aligned, context),
    added: aligned.filter((l) => l.kind === 'add').length,
    removed: aligned.filter((l) => l.kind === 'del').length,
    tooLarge: false,
  };
}
