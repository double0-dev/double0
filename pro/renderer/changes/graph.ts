// Lane layout for the Changes commit graph. Pure (tested in git-graph.test.ts):
// commits newest-first with parents never before children (as `git log
// --date-order` emits) in → per-row drawing instructions out. Classic
// Lane-tracking algorithm: each lane tracks the sha it expects next; a commit
// lands on the first lane expecting it (or opens one), its first parent
// continues the lane, extra parents fork out.

export type GraphCommitInput = { sha: string; parents: string[] };

export type GraphRow = {
  /** The lane holding this commit's dot. */
  lane: number;
  /** Draw the lane's line from the row top into the dot (a child continues above). */
  fromTop: boolean;
  /** Draw the lane's line from the dot to the row bottom (first parent below). */
  toBottom: boolean;
  /** Lanes whose line passes straight through this row. */
  through: number[];
  /** Other lanes ending into this dot (several children converge): top curves. */
  joins: number[];
  /** Lanes this dot connects out to for 2nd+ parents (merges): bottom curves. */
  forks: number[];
};

export type GraphLayout = {
  rows: GraphRow[];
  /** Highest lane count ever active - sizes the gutter. */
  maxLanes: number;
};

export function computeGraph(commits: GraphCommitInput[]): GraphLayout {
  // The log is truncated (--max-count), so parents can fall outside the loaded
  // window - especially on busy repos where one branch is a long chain of PR
  // merges whose second parents sit far below the cutoff. A lane opened for
  // such a parent would never close (its commit never appears) and run to the
  // bottom of the graph; hundreds of merges would stack one permanent lane
  // each. Cut-off parents end the line at their commit instead.
  const present = new Set(commits.map((c) => c.sha));
  const lanes: (string | null)[] = [];
  const rows: GraphRow[] = [];
  let maxLanes = 0;

  for (const commit of commits) {
    const slots: number[] = [];
    for (let i = 0; i < lanes.length; i++) if (lanes[i] === commit.sha) slots.push(i);

    const fromTop = slots.length > 0;
    let lane: number;
    if (slots.length > 0) {
      lane = slots[0];
    } else {
      const free = lanes.indexOf(null);
      if (free === -1) {
        lane = lanes.length;
        lanes.push(null);
      } else {
        lane = free;
      }
    }

    const beforeActive = lanes.map((sha) => sha != null);
    const joins = slots.slice(1);
    for (const j of joins) lanes[j] = null;

    const firstParent = commit.parents[0] ?? null;
    const continues = firstParent != null && present.has(firstParent);
    lanes[lane] = continues ? firstParent : null;
    const toBottom = continues;

    const forks: number[] = [];
    for (const parent of commit.parents.slice(1)) {
      if (!present.has(parent)) continue; // cut off by the window - no lane
      let idx = lanes.indexOf(parent);
      if (idx === -1) {
        const free = lanes.indexOf(null);
        if (free === -1) {
          idx = lanes.length;
          lanes.push(parent);
        } else {
          idx = free;
          lanes[idx] = parent;
        }
      }
      if (idx !== lane && !forks.includes(idx)) forks.push(idx);
    }

    const through: number[] = [];
    for (let i = 0; i < lanes.length; i++) {
      if (i === lane) continue;
      if (beforeActive[i] && lanes[i] != null && !joins.includes(i)) through.push(i);
    }

    maxLanes = Math.max(maxLanes, lanes.length);
    rows.push({ lane, fromTop, toBottom, through, joins, forks });

    // Retire empty outer lanes so later tips reuse tight indices.
    while (lanes.length > 0 && lanes[lanes.length - 1] == null) lanes.pop();
  }

  return { rows, maxLanes: Math.max(1, maxLanes) };
}

/**
 * A synthetic "uncommitted changes" row, rendered directly above the HEAD
 * commit's row in its lane (the HEAD row should then draw `fromTop`, linking
 * the two dots).
 */
export function wipRowFor(headRow: GraphRow): GraphRow {
  return {
    lane: headRow.lane,
    fromTop: false,
    toBottom: true,
    // Everything alive at the top of the HEAD row also passes the WIP row.
    through: [...new Set([...headRow.through, ...headRow.joins])].sort((a, b) => a - b),
    joins: [],
    forks: [],
  };
}

/**
 * A working-tree ("uncommitted changes") row pinned to the very top of the graph -
 * used when HEAD isn't the newest loaded commit (a branch is ahead), so it can't
 * sit directly above HEAD. Its dot is on HEAD's lane and it draws a line downward
 * (`toBottom`); the caller carries HEAD's lane through the rows between the top and
 * HEAD (see `carryLaneThrough`) so that line runs continuously down to HEAD.
 * Purely presentational - it changes where the row shows, not any git state.
 */
export function wipTopRowFor(headRow: GraphRow): GraphRow {
  return {
    lane: headRow.lane,
    fromTop: false,
    toBottom: true,
    through: [],
    joins: [],
    forks: [],
  };
}

/** Add `lane` to a row's straight-through lines (no-op if already present) - used
 * to run HEAD's lane up to the pinned WIP row above it. */
export function carryLaneThrough(row: GraphRow, lane: number): GraphRow {
  if (row.through.includes(lane)) return row;
  return { ...row, through: [...row.through, lane].sort((a, b) => a - b) };
}

export type StashInput = { sha: string; parents: string[]; time: number };

/** One row of a stash-augmented graph: a commit (by index into the input
 * list) or a stash node. `stashLanes` are the lanes this row must draw in the
 * stash color - lines of stashes passing through the row, and (on a parent
 * commit's row) the join curves of the stashes converging into it. */
export type GraphEntry<S extends StashInput> =
  | { kind: 'commit'; index: number; row: GraphRow; stashLanes?: number[] }
  | { kind: 'stash'; stash: S; row: GraphRow; stashLanes: number[] };

/**
 * Post-pass over a computed layout: each stash becomes a synthetic row at its
 * CHRONOLOGICAL position in the (newest-first) list - never below its
 * first-parent commit - on a fresh lane right of everything the graph uses
 * across its span, running down through the intervening rows into the
 * parent's dot (the parent row gains the join). Date placement keeps the one
 * stash row consistent with the log's own --date-order and floats fresh
 * shelved work to the top of the graph. Deliberately not part of
 * computeGraph: a stash fed through the lane algorithm would book the first
 * free lane - a topmost stash would steal lane 0 and render as a straight
 * parent-child chain instead of a side node. Stashes whose parent isn't in
 * the loaded window are skipped (same rule as cut-off merge parents).
 */
export function insertStashRows<S extends StashInput>(
  commits: readonly (GraphCommitInput & { time: number })[],
  layout: GraphLayout,
  stashes: readonly S[],
): { entries: GraphEntry<S>[]; maxLanes: number } {
  const indexBySha = new Map(commits.map((c, i) => [c.sha, i]));
  type Placement = { stash: S; at: number; parentIdx: number; lane: number };
  const placements: Placement[] = [];
  for (const s of stashes) {
    const parentIdx = s.parents.length > 0 ? indexBySha.get(s.parents[0]) : undefined;
    if (parentIdx == null) continue;
    // Date position: above the first commit at-or-older than the stash;
    // clamped so a clock-skewed stash never sinks below its own base.
    let at = commits.findIndex((c) => c.time <= s.time);
    if (at === -1 || at > parentIdx) at = parentIdx;
    placements.push({ stash: s, at, parentIdx, lane: 0 });
  }
  if (placements.length === 0) {
    return {
      entries: commits.map((_, i) => ({ kind: 'commit', index: i, row: layout.rows[i] })),
      maxLanes: layout.maxLanes,
    };
  }
  // Top-to-bottom emit order; ties (same position) put the newer stash first.
  // Sort is stable, so equal times keep stash-list order (newest index first).
  placements.sort((a, b) => a.at - b.at || b.stash.time - a.stash.time);

  // A stash's line spans commit rows [at..parentIdx] - its lane must clear
  // every lane the graph draws there, and every already-placed stash whose
  // span overlaps.
  const rowMax = (row: GraphRow): number =>
    Math.max(row.lane, ...row.through, ...row.joins, ...row.forks);
  placements.forEach((p, k) => {
    let lane = 0;
    for (let i = p.at; i <= p.parentIdx; i++) lane = Math.max(lane, rowMax(layout.rows[i]) + 1);
    for (let j = 0; j < k; j++) {
      const q = placements[j];
      if (q.at <= p.parentIdx && p.at <= q.parentIdx) lane = Math.max(lane, q.lane + 1);
    }
    p.lane = lane;
  });

  const entries: GraphEntry<S>[] = [];
  let maxLanes = layout.maxLanes;
  const asc = (a: number, b: number): number => a - b;
  for (let i = 0; i < commits.length; i++) {
    const row = layout.rows[i];
    // Lanes alive at the top edge of this commit row - they pass every stash
    // row inserted right above it.
    const aliveAtTop = [
      ...new Set([...(row.fromTop ? [row.lane] : []), ...row.through, ...row.joins]),
    ].sort(asc);
    placements.forEach((p, k) => {
      if (p.at !== i) return;
      // Other stashes' lines crossing this stash row: started higher up (or
      // emitted above it at the same position) and not yet joined.
      const passing = placements
        .filter((q, j) => q !== p && q.parentIdx >= i && (q.at < i || (q.at === i && j < k)))
        .map((q) => q.lane)
        .sort(asc);
      entries.push({
        kind: 'stash',
        stash: p.stash,
        row: {
          lane: p.lane,
          fromTop: false,
          toBottom: true,
          through: [...aliveAtTop, ...passing].sort(asc),
          joins: [],
          forks: [],
        },
        stashLanes: passing,
      });
      maxLanes = Math.max(maxLanes, p.lane + 1);
    });
    const joinsHere = placements.filter((p) => p.parentIdx === i).map((p) => p.lane);
    const throughHere = placements.filter((p) => p.at <= i && p.parentIdx > i).map((p) => p.lane);
    if (joinsHere.length === 0 && throughHere.length === 0) {
      entries.push({ kind: 'commit', index: i, row });
      continue;
    }
    entries.push({
      kind: 'commit',
      index: i,
      row: {
        ...row,
        through: [...row.through, ...throughHere].sort(asc),
        joins: [...row.joins, ...joinsHere],
      },
      stashLanes: [...joinsHere, ...throughHere].sort(asc),
    });
  }
  return { entries, maxLanes };
}

// Per-lane stroke colors, cycling - the first four match the design's lanes
// (primary, blue, subtle, warning). CSS vars resolve per theme at paint time.
const LANE_COLORS = [
  'var(--primary)',
  '#60a5fa',
  'var(--foreground-subtle)',
  'var(--warning)',
  '#8b5cf6',
  '#ec4899',
  '#14b8a6',
  '#f97316',
];

export function laneColor(lane: number): string {
  return LANE_COLORS[lane % LANE_COLORS.length];
}

// Gutter geometry (lane centers at x = 12 + 18·lane; rows
// are 40px two-line author/message rows).
export const GRAPH_ROW_HEIGHT = 40;
export const GRAPH_LANE_STEP = 18;
export const GRAPH_LANE_X0 = 12;

/** Hard ceiling on rendered lanes. Histories can hold more lanes open than
 * fit any reasonable gutter (imported repos, clock-skewed dates); beyond this
 * the gutter stops growing and far lanes clip instead of pushing the commit
 * text off-screen. */
export const GRAPH_MAX_RENDER_LANES = 16;

/** Gutter width for a layout - the design's 80px fits three lanes; capped so
 * lane-heavy histories can't squeeze out the commit text. */
export function gutterWidth(maxLanes: number): number {
  return Math.min(
    Math.max(80, GRAPH_LANE_X0 + GRAPH_LANE_STEP * maxLanes),
    GRAPH_LANE_X0 + GRAPH_LANE_STEP * GRAPH_MAX_RENDER_LANES,
  );
}

export const laneX = (lane: number): number => GRAPH_LANE_X0 + GRAPH_LANE_STEP * lane;
