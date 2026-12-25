import { describe, expect, it } from 'vitest';
import {
  carryLaneThrough,
  computeGraph,
  gutterWidth,
  insertStashRows,
  laneColor,
  wipRowFor,
  wipTopRowFor,
  type GraphCommitInput,
} from './graph';

describe('computeGraph', () => {
  it('lays a linear history on one lane', () => {
    const { rows, maxLanes } = computeGraph([
      { sha: 'c', parents: ['b'] },
      { sha: 'b', parents: ['a'] },
      { sha: 'a', parents: [] },
    ]);
    expect(maxLanes).toBe(1);
    expect(rows.map((r) => r.lane)).toEqual([0, 0, 0]);
    expect(rows.map((r) => r.fromTop)).toEqual([false, true, true]);
    expect(rows.map((r) => r.toBottom)).toEqual([true, true, false]);
    expect(rows.every((r) => r.through.length === 0)).toBe(true);
  });

  it('forks a merge commit out to its second parent lane', () => {
    // m merges b into the mainline: m → (a, b); b → a; a root.
    const { rows, maxLanes } = computeGraph([
      { sha: 'm', parents: ['a', 'b'] },
      { sha: 'b', parents: ['a'] },
      { sha: 'a', parents: [] },
    ]);
    expect(maxLanes).toBe(2);
    const [m, b, a] = rows;
    expect(m.lane).toBe(0);
    expect(m.forks).toEqual([1]); // curve out to b's lane
    expect(b.lane).toBe(1);
    expect(b.fromTop).toBe(true);
    expect(b.through).toEqual([0]); // mainline passes through
    expect(a.lane).toBe(0);
    expect(a.joins).toEqual([1]); // b's lane converges back
    expect(a.toBottom).toBe(false);
  });

  it('gives an unrelated tip its own lane and reuses freed lanes', () => {
    const { rows } = computeGraph([
      { sha: 't1', parents: ['a'] },
      { sha: 't2', parents: ['a'] },
      { sha: 'a', parents: [] },
    ]);
    expect(rows[0].lane).toBe(0);
    expect(rows[1].lane).toBe(1); // second tip: new lane
    expect(rows[1].fromTop).toBe(false);
    expect(rows[2].lane).toBe(0);
    expect(rows[2].joins).toEqual([1]);
  });

  it('closes lanes whose parents are cut off by the log window', () => {
    // A long chain of PR merges with every branch side below the --max-count
    // cutoff (the big-repo staircase): no lane may leak per merge row.
    const { rows, maxLanes } = computeGraph([
      { sha: 'm3', parents: ['m2', 'p3'] },
      { sha: 'm2', parents: ['m1', 'p2'] },
      { sha: 'm1', parents: ['m0', 'p1'] }, // m0 cut off as well
    ]);
    expect(maxLanes).toBe(1);
    expect(rows.map((r) => r.lane)).toEqual([0, 0, 0]);
    expect(rows.every((r) => r.forks.length === 0)).toBe(true);
    expect(rows.every((r) => r.through.length === 0)).toBe(true);
    expect(rows.map((r) => r.toBottom)).toEqual([true, true, false]);
  });

  it('still forks to second parents inside the window', () => {
    const { rows } = computeGraph([
      { sha: 'm', parents: ['a', 'b'] },
      { sha: 'b', parents: ['x'] }, // x cut off: b's line ends at its dot
      { sha: 'a', parents: [] },
    ]);
    expect(rows[0].forks).toEqual([1]);
    expect(rows[1].lane).toBe(1);
    expect(rows[1].toBottom).toBe(false);
  });

  it('keeps unrelated lanes flowing through merge rows', () => {
    // Two chains: x2→x1 on one lane; m→(a,b) merge on another.
    const { rows } = computeGraph([
      { sha: 'x2', parents: ['x1'] },
      { sha: 'm', parents: ['a', 'b'] },
      { sha: 'b', parents: ['a'] },
      { sha: 'x1', parents: [] },
      { sha: 'a', parents: [] },
    ]);
    const m = rows[1];
    expect(m.lane).toBe(1);
    expect(m.through).toEqual([0]); // x-chain unaffected
    expect(m.forks).toEqual([2]);
  });
});

describe('wipRowFor', () => {
  it('sits in the head lane and carries its through-lanes', () => {
    const head = { lane: 1, fromTop: false, toBottom: true, through: [0], joins: [2], forks: [] };
    const wip = wipRowFor(head);
    expect(wip.lane).toBe(1);
    expect(wip.toBottom).toBe(true);
    expect(wip.fromTop).toBe(false);
    expect(wip.through).toEqual([0, 2]);
  });
});

describe('wipTopRowFor', () => {
  it('pins to the top on HEAD lane and draws a line downward', () => {
    const head = { lane: 1, fromTop: true, toBottom: true, through: [0], joins: [], forks: [] };
    const wip = wipTopRowFor(head);
    expect(wip.lane).toBe(1); // dot stays on HEAD's lane/colour
    expect(wip.fromTop).toBe(false);
    expect(wip.toBottom).toBe(true); // the branch line follows the WIP dot down
    expect(wip.through).toEqual([]);
  });
});

describe('carryLaneThrough', () => {
  it('adds the lane as a straight-through line, sorted, without duplicating', () => {
    const row = { lane: 0, fromTop: true, toBottom: true, through: [2], joins: [], forks: [] };
    expect(carryLaneThrough(row, 1).through).toEqual([1, 2]);
    // Already present → returns the row untouched.
    expect(carryLaneThrough(row, 2)).toBe(row);
  });
});

describe('geometry', () => {
  it('matches the design gutter for up to three lanes, then grows', () => {
    expect(gutterWidth(1)).toBe(80);
    expect(gutterWidth(3)).toBe(80);
    expect(gutterWidth(6)).toBe(120);
  });

  it('cycles lane colors', () => {
    expect(laneColor(0)).toBe(laneColor(8));
  });
});

describe('insertStashRows', () => {
  type TimedInput = GraphCommitInput & { time: number };
  const stash = (
    sha: string,
    parent: string,
    time: number,
  ): { sha: string; parents: string[]; time: number } => ({
    sha,
    parents: [parent, `${sha}-index`, `${sha}-untracked`],
    time,
  });
  const layoutOf = (commits: TimedInput[]) => computeGraph(commits);

  it('hangs a stash off its parent on a fresh side lane, joined by a curve', () => {
    const commits: TimedInput[] = [
      { sha: 'head', parents: ['a'], time: 200 },
      { sha: 'a', parents: [], time: 100 },
    ];
    const { entries, maxLanes } = insertStashRows(commits, layoutOf(commits), [
      stash('s0', 'head', 300),
    ]);
    expect(entries.map((e) => e.kind)).toEqual(['stash', 'commit', 'commit']);
    const [s, head] = entries;
    // The stash must NOT take the parent's lane (a topmost stash fed through
    // the lane algorithm would grab lane 0 and render as a straight chain).
    expect(s.row.lane).toBe(1);
    expect(s.row.fromTop).toBe(false);
    expect(s.row.toBottom).toBe(true);
    expect(head.row.lane).toBe(0);
    expect(head.row.joins).toEqual([1]);
    expect(head.kind === 'commit' && head.stashLanes).toEqual([1]);
    expect(maxLanes).toBe(2);
  });

  it('floats a fresh stash to its date position, its lane running down to the parent', () => {
    // The merge of b is newer than b but OLDER than the stash: the stash
    // sorts chronologically to the very top, its line carried through the
    // merge row into b's dot (never tucked beneath the merge).
    const commits: TimedInput[] = [
      { sha: 'm', parents: ['a', 'b'], time: 200 },
      { sha: 'b', parents: ['a'], time: 150 },
      { sha: 'a', parents: [], time: 100 },
    ];
    const { entries, maxLanes } = insertStashRows(commits, layoutOf(commits), [
      stash('s0', 'b', 300),
    ]);
    expect(entries.map((e) => e.kind)).toEqual(['stash', 'commit', 'commit', 'commit']);
    const [s, m, b] = entries;
    expect(s.row.lane).toBe(2);
    expect(s.row.toBottom).toBe(true);
    expect(m.kind === 'commit' && m.row.through).toContain(2);
    expect(m.kind === 'commit' && m.stashLanes).toEqual([2]);
    expect(b.kind === 'commit' && b.row.joins).toContain(2);
    expect(b.kind === 'commit' && b.stashLanes).toEqual([2]);
    expect(maxLanes).toBe(3);
  });

  it('leaves an older stash at its date position, directly above its parent', () => {
    const commits: TimedInput[] = [
      { sha: 'm', parents: ['a', 'b'], time: 200 },
      { sha: 'b', parents: ['a'], time: 150 },
      { sha: 'a', parents: [], time: 100 },
    ];
    const { entries } = insertStashRows(commits, layoutOf(commits), [stash('s0', 'b', 175)]);
    expect(entries.map((e) => e.kind)).toEqual(['commit', 'stash', 'commit', 'commit']);
    const s = entries[1];
    // b sits on lane 1 with lane 0 through and fromTop - both pass the stash row.
    expect(s.row.lane).toBe(2);
    expect(s.row.through).toEqual([0, 1]);
    const b = entries[2];
    expect(b.kind === 'commit' && b.row.joins).toContain(2);
  });

  it('clamps a clock-skewed stash to sit above its own base', () => {
    // A stash "older" than its parent (skewed clock) must still hang above
    // it - a stash row below its base commit would draw an impossible edge.
    const commits: TimedInput[] = [
      { sha: 'head', parents: ['a'], time: 200 },
      { sha: 'a', parents: [], time: 100 },
    ];
    const { entries } = insertStashRows(commits, layoutOf(commits), [stash('s0', 'head', 50)]);
    expect(entries.map((e) => e.kind)).toEqual(['stash', 'commit', 'commit']);
  });

  it('stacks several stashes on one parent, newest on top, each on its own lane', () => {
    const commits: TimedInput[] = [
      { sha: 'head', parents: ['a'], time: 200 },
      { sha: 'a', parents: [], time: 100 },
    ];
    const { entries, maxLanes } = insertStashRows(commits, layoutOf(commits), [
      stash('s0', 'head', 400),
      stash('s1', 'head', 300),
    ]);
    expect(entries.map((e) => e.kind)).toEqual(['stash', 'stash', 'commit', 'commit']);
    const [s0, s1, head] = entries;
    expect(s0.kind === 'stash' && s0.stash.sha).toBe('s0');
    expect(s0.row.lane).toBe(1);
    expect(s1.row.lane).toBe(2);
    // The first stash's line passes through the second stash's row, drawn
    // stash-colored.
    expect(s1.row.through).toContain(1);
    expect(s1.kind === 'stash' && s1.stashLanes).toEqual([1]);
    expect(head.row.joins).toEqual([1, 2]);
    expect(maxLanes).toBe(3);
  });

  it('skips a stash whose parent is outside the loaded window', () => {
    const commits: TimedInput[] = [{ sha: 'head', parents: ['a'], time: 200 }];
    const { entries, maxLanes } = insertStashRows(commits, layoutOf(commits), [
      stash('s0', 'gone', 300),
    ]);
    expect(entries.map((e) => e.kind)).toEqual(['commit']);
    expect(maxLanes).toBe(1);
  });

  it('is a no-op pass-through without stashes', () => {
    const commits: TimedInput[] = [
      { sha: 'b', parents: ['a'], time: 200 },
      { sha: 'a', parents: [], time: 100 },
    ];
    const layout = layoutOf(commits);
    const { entries, maxLanes } = insertStashRows(commits, layout, []);
    expect(entries.map((e) => e.kind)).toEqual(['commit', 'commit']);
    expect(entries.map((e) => e.row)).toEqual(layout.rows);
    expect(maxLanes).toBe(layout.maxLanes);
  });
});
