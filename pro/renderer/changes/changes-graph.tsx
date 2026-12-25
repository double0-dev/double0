import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { createPortal } from 'react-dom';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  Archive,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Cherry,
  Cloud,
  GitBranch,
  GitBranchPlus,
  GitMerge,
  Laptop,
  RotateCcw,
  Search,
  Tag,
  TriangleAlert,
  Undo2,
} from 'lucide-react';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu';
import { useGit } from './git-context';
import { changesKey, useRememberedState } from './remembered';
import {
  computeGraph,
  insertStashRows,
  laneColor,
  laneX,
  gutterWidth,
  wipRowFor,
  wipTopRowFor,
  carryLaneThrough,
  GRAPH_ROW_HEIGHT,
  type GraphRow,
} from './graph';
import { commitMenuActions, commitsLeaving, headAncestry, stoppedLabel } from './history-actions';
import { consolidateRefs, remoteOnlyTagsBySha, type RefChipModel } from './refs';
import { stashRefName, stashToCommit } from './stash';
import type { GitCommit, GitStash } from '@renderer/lib/git/types';
import { isAvatarUrlFailed, markAvatarUrlFailed, useGravatarUrl } from '@renderer/lib/gravatar';
import { initialsOf, relativeShort } from '@renderer/lib/format';
import { useAppFontScale } from '@renderer/lib/settings/ui-font-settings';
import { CHANGES_BASE_FONT_SIZE } from './font';
import { useNow } from '@renderer/lib/use-now';
import { cn } from '@renderer/lib/utils';
import { NewBranchDialog } from './new-branch-dialog';
import { NewTagDialog } from './new-tag-dialog';
import { ResetDialog } from './reset-dialog';
import { StashMenuItems } from './stash-menu-items';
import { TagMenuItems } from './tag-menu-items';

const AVATAR_COLORS = ['#3b82f6', '#8b5cf6', 'var(--primary)', '#ec4899', '#f59e0b', '#14b8a6'];
const BOT_RE = /\[bot\]|\bbot\b|dependabot|renovate|github-actions/i;

/** Branches the scope dropdown lists before truncating - mounting thousands
 * of menu items stalls the open; the rest solo from the dock panel's
 * filtered list. */
const DROPDOWN_BRANCH_CAP = 200;

/** Scroll offset per (repo, scope). The graph unmounts while a diff or the
 * merge view covers the content area; without this, closing them dumps the
 * user back at the top of the list. */
const scrollMemory = new Map<string, number>();

function avatarStyle(author: string): CSSProperties {
  let hash = 0;
  for (let i = 0; i < author.length; i++) hash = (hash * 31 + author.charCodeAt(i)) | 0;
  return { backgroundColor: AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length] };
}

/**
 * Author avatar: the best available picture over an initials circle. Candidate
 * chain: the hosting provider's avatar (`src`, resolved by the integration) →
 * Gravatar for the commit email → the initials, which stay visible while an
 * image loads and remain when both sources fail (no picture / offline).
 */
function Avatar({
  author,
  email,
  src,
}: {
  author: string;
  email: string | null;
  src?: string | null;
}) {
  const gravatar = useGravatarUrl(email, 44);
  const [, rerender] = useState(0);
  const url = [src ?? null, gravatar].find((u) => u != null && !isAvatarUrlFailed(u)) ?? null;

  // Sized off the ui-font scale (not em - em would resolve against the
  // avatar's own initials font), keeping the design's 8px-on-22px proportion
  // at every Changes font setting.
  if (BOT_RE.test(author)) {
    return (
      <span
        title={author}
        className="flex size-[calc(22px*var(--ui-font-scale,1))] shrink-0 items-center justify-center rounded-full bg-muted"
      >
        <Bot className="size-[calc(12px*var(--ui-font-scale,1))] text-foreground-muted" />
      </span>
    );
  }
  return (
    <span
      title={author}
      style={avatarStyle(author)}
      className="relative flex size-[calc(22px*var(--ui-font-scale,1))] shrink-0 items-center justify-center overflow-hidden rounded-full text-[length:calc(8px*var(--ui-font-scale,1))] font-bold text-white"
    >
      {initialsOf(author)}
      {url && (
        <img
          src={url}
          alt=""
          draggable={false}
          className="absolute inset-0 size-full object-cover"
          onError={() => {
            markAvatarUrlFailed(url);
            rerender((n) => n + 1);
          }}
        />
      )}
    </span>
  );
}

/** Tint a ref pill with its commit's lane color (12% fill / 30% border). */
function lanePillStyle(color: string, borderPct = 30): CSSProperties {
  return {
    color,
    backgroundColor: `color-mix(in srgb, ${color} 12%, transparent)`,
    borderColor: `color-mix(in srgb, ${color} ${borderPct}%, transparent)`,
  };
}

/**
 * One consolidated ref chip: leading icon (check =
 * checked-out, branch, or tag), the name, then - for branches - a thin
 * divider and presence icons: laptop = exists locally, cloud = exists on a
 * remote. `main` + `origin/main` render as ONE chip this way.
 */
function RefChip({ chip, color }: { chip: RefChipModel; color: string }) {
  const title = chip.refs.join(' · ');
  const presence = (chip.local || chip.remote) && (
    <>
      <span aria-hidden className="h-[0.85em] w-px shrink-0 bg-current opacity-40" />
      {chip.local && <Laptop className="size-[1.1em] shrink-0" />}
      {chip.remote && <Cloud className="size-[1.1em] shrink-0" />}
    </>
  );
  if (chip.head) {
    return (
      <span
        title={title}
        className="flex shrink-0 items-center gap-[3px] rounded-full border border-accent-foreground/30 bg-accent px-[5px] py-px font-mono text-[length:calc(1em_-_2px)] font-semibold text-accent-foreground"
      >
        <Check className="size-[1.1em] shrink-0" />
        {chip.name}
        {presence}
      </span>
    );
  }
  if (chip.kind === 'tag') {
    // Tags get their own hue (--tag, a cyan outside the lane palette) so
    // they scan apart from branch chips at a glance. Presence reads like a
    // branch chip's: laptop = the tag exists here, cloud = the remote has it.
    // A remote-only tag (on origin, not fetched) is the hollow dashed variant
    // and carries no `data-tag` - there is nothing local to push or delete.
    return (
      <span
        title={title}
        data-tag={chip.local ? chip.name : undefined}
        style={lanePillStyle('var(--tag)', chip.local ? 30 : 45)}
        className={cn(
          'flex shrink-0 items-center gap-[3px] rounded-full border px-[5px] py-px font-mono text-[length:calc(1em_-_2px)] font-semibold',
          !chip.local && 'border-dashed',
        )}
      >
        <Tag className="size-[1.1em] shrink-0" />
        {chip.name}
        {presence}
      </span>
    );
  }
  if (!chip.local) {
    // Remote-only: the same lane tint as local chips so it stays visible,
    // with a dashed border (plus the cloud icon) marking it as not checked
    // out anywhere locally. Border mix boosted - dashes eat half the stroke.
    return (
      <span
        title={title}
        style={lanePillStyle(color, 45)}
        className="flex shrink-0 items-center gap-[3px] rounded-full border border-dashed px-[5px] py-px font-mono text-[length:calc(1em_-_2px)] font-semibold"
      >
        <GitBranch className="size-[1.1em] shrink-0" />
        {chip.name}
        {presence}
      </span>
    );
  }
  return (
    <span
      title={title}
      style={lanePillStyle(color)}
      className="flex shrink-0 items-center gap-[3px] rounded-full border px-[5px] py-px font-mono text-[length:calc(1em_-_2px)] font-semibold"
    >
      <GitBranch className="size-[1.1em] shrink-0" />
      {chip.name}
      {presence}
    </span>
  );
}

/** Gap between chips - must match the strip's `gap-1`. */
const CHIP_GAP = 4;
/** Width reserved for the `+N` pill (plus its gap) once chips collapse. */
const MORE_PILL_RESERVE = 34;

/**
 * The `+N` pill shown when chips don't fit; hovering it opens a floating
 * panel listing EVERY ref on the commit in full. Hand-rolled portal (fixed
 * position, grace timer) - the virtualized, overflow-clipped list would cut
 * off an absolutely-positioned panel.
 */
function MorePill({
  chips,
  count,
  color,
}: {
  chips: RefChipModel[];
  count: number;
  color: string;
}) {
  const anchor = useRef<HTMLSpanElement | null>(null);
  const closeTimer = useRef<number | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  const cancelClose = (): void => {
    if (closeTimer.current != null) window.clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };
  const open = (): void => {
    cancelClose();
    const r = anchor.current?.getBoundingClientRect();
    if (!r) return;
    // Estimate the panel height to flip above the pill near the viewport
    // bottom; clamp the left edge so it never runs off-screen.
    const estHeight = chips.length * 22 + 14;
    const top =
      r.bottom + estHeight + 8 > window.innerHeight ? r.top - estHeight - 4 : r.bottom + 4;
    setPos({ left: Math.max(8, Math.min(r.left, window.innerWidth - 300)), top });
  };
  const scheduleClose = (): void => {
    cancelClose();
    closeTimer.current = window.setTimeout(() => setPos(null), 120);
  };
  // The panel is anchored to a screen position - any scroll underneath would
  // strand it, so just dismiss.
  useEffect(() => {
    if (!pos) return;
    const close = (): void => setPos(null);
    window.addEventListener('scroll', close, { capture: true });
    return () => window.removeEventListener('scroll', close, { capture: true });
  }, [pos]);
  useEffect(() => cancelClose, []);

  return (
    <>
      <span
        ref={anchor}
        data-more
        onMouseEnter={open}
        onMouseLeave={scheduleClose}
        className="flex shrink-0 cursor-default items-center rounded-full border border-border px-[5px] py-px font-mono text-[length:calc(1em_-_2px)] font-semibold text-foreground-muted"
      >
        +{count}
      </span>
      {pos &&
        createPortal(
          <div
            onMouseEnter={cancelClose}
            onMouseLeave={scheduleClose}
            style={{ left: pos.left, top: pos.top }}
            className="fixed z-50 flex max-w-80 flex-col items-start gap-1 rounded-md border bg-popover p-1.5 text-[length:calc(11px*var(--ui-font-scale,1))] shadow-lg"
          >
            {chips.map((c) => (
              <RefChip key={c.key} chip={c} color={color} />
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}

/**
 * The chip strip on a row's author line. Renders every chip while there is
 * room and collapses the tail into a `+N` pill ONLY when the row runs out of
 * space. Widths come from a dedicated invisible measurement layer that always
 * holds the FULL chip set - measuring the visible (possibly already-sliced)
 * strip could go stale when a commit's refs change after a collapse, leaving
 * a `+N` pill despite plenty of room.
 */
function RefChips({
  chips,
  color,
  measureKey,
}: {
  chips: RefChipModel[];
  color: string;
  /** Changes when chip metrics change (font scale) - triggers a re-measure. */
  measureKey: number;
}) {
  const outerRef = useRef<HTMLDivElement | null>(null);
  const measureRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(chips.length);

  useLayoutEffect(() => {
    const outer = outerRef.current;
    const meas = measureRef.current;
    if (!outer || !meas || chips.length === 0) return;
    const fit = (): void => {
      const widths = Array.from(meas.children, (c) => (c as HTMLElement).offsetWidth);
      const available = outer.clientWidth;
      let total = 0;
      widths.forEach((w, i) => (total += (i > 0 ? CHIP_GAP : 0) + w));
      if (total <= available) {
        setVisible(widths.length);
        return;
      }
      let used = 0;
      let count = 0;
      while (count < widths.length) {
        const w = (count > 0 ? CHIP_GAP : 0) + widths[count];
        if (used + w + CHIP_GAP + MORE_PILL_RESERVE > available) break;
        used += w;
        count++;
      }
      setVisible(count);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(outer);
    // Chip widths change when the mono font swaps in - re-fit once it lands.
    let cancelled = false;
    void document.fonts?.ready.then(() => {
      if (!cancelled) fit();
    });
    return () => {
      cancelled = true;
      ro.disconnect();
    };
  }, [chips, measureKey]);

  const shown = Math.min(visible, chips.length);
  return (
    <div ref={outerRef} className="relative flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
      {/* Measurement layer: every chip, laid out identically but invisible. */}
      <div
        ref={measureRef}
        aria-hidden
        className="invisible absolute left-0 top-0 flex items-center gap-1"
      >
        {chips.map((chip) => (
          <RefChip key={chip.key} chip={chip} color={color} />
        ))}
      </div>
      {chips.slice(0, shown).map((chip) => (
        <RefChip key={chip.key} chip={chip} color={color} />
      ))}
      {shown < chips.length && (
        <MorePill chips={chips} count={chips.length - shown} color={color} />
      )}
    </div>
  );
}

/**
 * First-push prompt pinned above the graph (the conflict banner's sibling):
 * PUSH found the current branch has no upstream, so instead of assuming
 * `origin HEAD`, ask which remote/branch it should push to and track.
 */
function PushUpstreamBanner({ branch }: { branch: string }) {
  const git = useGit();
  const remotes = git.refs?.remotes.map((r) => r.name) ?? [];
  // refs still loading (or, defensively, empty): origin is git's default.
  const options = remotes.length > 0 ? remotes : ['origin'];
  const [remote, setRemote] = useState(options.includes('origin') ? 'origin' : options[0]);
  const [name, setName] = useState(branch);
  const busy = git.busy != null;
  const canPush = !busy && name.trim().length > 0;
  const submit = (): void => {
    if (canPush) void git.confirmPushUpstream(remote, name.trim());
  };
  return (
    // A long branch name must shrink, never widen the row: the field's
    // autoFocus scrolled the clipped graph column sideways to reach it, and
    // the whole graph sat shifted left under a cut-off Push button.
    <div className="flex h-9 min-w-0 shrink-0 items-center gap-2 overflow-hidden border-b border-primary/25 bg-primary/[0.08] px-3">
      <GitBranch className="size-3.5 shrink-0 text-primary" />
      <span title={branch} className="min-w-[8ch] truncate font-mono font-semibold text-foreground">
        {branch}
      </span>
      <span className="shrink-0 whitespace-nowrap text-foreground-muted">
        has no upstream - push to:
      </span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            title="Remote to push to"
            className="flex max-w-32 shrink-0 items-center gap-1 rounded-md border border-border bg-input px-2 py-[3px] font-mono text-foreground outline-none transition-colors hover:border-border-strong"
          >
            <span className="truncate">{remote}</span>
            <ChevronDown className="size-[11px] shrink-0 text-foreground-muted" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {options.map((r) => (
            <DropdownMenuItem
              key={r}
              onSelect={() => setRemote(r)}
              className="font-mono text-[length:calc(11px*var(--ui-font-scale,1))]"
            >
              <span className="min-w-0 flex-1 truncate">{r}</span>
              {remote === r && <Check className="size-3 text-primary" />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <span className="shrink-0 text-foreground-subtle">/</span>
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') submit();
          if (e.key === 'Escape') git.cancelPushPrompt();
        }}
        autoFocus
        spellCheck={false}
        aria-label="Remote branch name"
        className="w-44 min-w-24 rounded-md border border-border bg-input px-2 py-[3px] font-mono text-foreground outline-none focus:border-ring"
      />
      <span className="min-w-0 flex-1" />
      <button
        type="button"
        disabled={!canPush}
        onClick={submit}
        className="shrink-0 rounded-full bg-primary px-2.5 py-px font-mono text-[length:calc(1em_-_1px)] font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
      >
        Push
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => git.cancelPushPrompt()}
        className="shrink-0 rounded-full border border-border px-2.5 py-px font-mono text-[length:calc(1em_-_1px)] font-semibold text-foreground-muted transition-colors hover:text-foreground disabled:opacity-50"
      >
        Cancel
      </button>
    </div>
  );
}

/** One row's lane gutter: through-lines, the dot, and join/fork curves. The
 * gutter width is capped (GRAPH_MAX_RENDER_LANES) - lanes past it are dropped
 * rather than drawn off-canvas, and a dot whose own lane overflows pins to
 * the gutter's edge. */
function LaneGutter({
  row,
  width,
  height,
  wip,
  stash,
  stashLanes,
}: {
  row: GraphRow;
  width: number;
  /** Row height - tracks the Changes font-size setting. */
  height: number;
  wip?: boolean;
  /** A stash node's row: hollow ring dot, its lane in the stash color. */
  stash?: boolean;
  /** Lanes carrying a stash's line through/into this row - drawn in the
   * stash color instead of the lane palette. */
  stashLanes?: number[];
}) {
  const visible = (lane: number): boolean => laneX(lane) < width;
  const cx = Math.min(laneX(row.lane), width - 8);
  const cy = height / 2;
  const stashSet = stashLanes && stashLanes.length > 0 ? new Set(stashLanes) : null;
  const colorFor = (lane: number): string =>
    stashSet?.has(lane) ? 'var(--stash)' : laneColor(lane);
  const color = stash ? 'var(--stash)' : laneColor(row.lane);
  return (
    <svg width={width} height={height} className="shrink-0" aria-hidden style={{ minWidth: width }}>
      {row.through.filter(visible).map((lane) => (
        <line
          key={`t${lane}`}
          x1={laneX(lane)}
          y1={0}
          x2={laneX(lane)}
          y2={height}
          stroke={colorFor(lane)}
          strokeWidth={2}
        />
      ))}
      {row.fromTop && <line x1={cx} y1={0} x2={cx} y2={cy} stroke={color} strokeWidth={2} />}
      {row.toBottom && <line x1={cx} y1={cy} x2={cx} y2={height} stroke={color} strokeWidth={2} />}
      {row.joins.filter(visible).map((lane) => (
        <path
          key={`j${lane}`}
          d={`M ${laneX(lane)} 0 C ${laneX(lane)} ${cy - 4}, ${cx} ${cy - 7}, ${cx} ${cy}`}
          stroke={colorFor(lane)}
          strokeWidth={2}
          strokeLinecap="round"
          fill="none"
        />
      ))}
      {row.forks.filter(visible).map((lane) => (
        <path
          key={`f${lane}`}
          d={`M ${cx} ${cy} C ${cx} ${cy + 7}, ${laneX(lane)} ${cy + 4}, ${laneX(lane)} ${height}`}
          stroke={laneColor(lane)}
          strokeWidth={2}
          strokeLinecap="round"
          fill="none"
        />
      ))}
      {wip ? (
        // A ring with a bright core - the working-tree node reads as "live", set
        // apart from the solid commit dots.
        <>
          <circle cx={cx} cy={cy} r={6} fill={color} opacity={0.18} />
          <circle cx={cx} cy={cy} r={5} fill="var(--background)" stroke={color} strokeWidth={2} />
          <circle cx={cx} cy={cy} r={2.25} fill={color} />
        </>
      ) : stash ? (
        // A hollow ring - shelved work, not a commit on any branch.
        <circle cx={cx} cy={cy} r={4} fill="var(--background)" stroke={color} strokeWidth={2} />
      ) : (
        <circle cx={cx} cy={cy} r={4} fill={color} stroke="var(--background)" strokeWidth={2} />
      )}
    </svg>
  );
}

type DisplayRow =
  | { kind: 'wip'; row: GraphRow }
  | { kind: 'commit'; row: GraphRow; commit: GitCommit; stashLanes?: number[] }
  | { kind: 'stash'; row: GraphRow; stash: GitStash; stashLanes: number[] };

/** What one virtualized list row shows: a lane-graph row, or (while
 * searching) a flat match without the gutter. */
type ListItem = DisplayRow | { kind: 'search'; commit: GitCommit };

/**
 * One commit row. Memoized - with hundreds of rows mounted, every selection
 * click, clock tick or status refresh would otherwise re-render all of them;
 * with this, only rows whose props actually changed re-render.
 */
const CommitRow = memo(function CommitRow({
  commit,
  row,
  gutter,
  rowHeight,
  selected,
  laneCol,
  avatarSrc,
  now,
  stashLanes,
  onSelect,
  onShowMenu,
  remoteTags,
  remoteOnlyTags,
}: {
  commit: GitCommit;
  /** Lane-layout row; null for flat search results (no gutter). */
  row: GraphRow | null;
  gutter: number;
  rowHeight: number;
  selected: boolean;
  laneCol: string;
  avatarSrc: string | null;
  now: number;
  /** Lanes of stashes joining this commit - their curves draw stash-colored. */
  stashLanes?: number[];
  onSelect: (commit: GitCommit | null) => void;
  /** Right-click - tells the shared context menu which commit it's for, and
   * which tag pill (if any) the click landed on. */
  onShowMenu: (commit: GitCommit, tag: string | null) => void;
  /** Tag presence for the chips (see TagPresence); one Set / list per remote
   * read, so the memoized row only re-renders when the answer changes. */
  remoteTags?: ReadonlySet<string>;
  remoteOnlyTags?: readonly string[];
}) {
  const isMerge = commit.parents.length > 1;
  const chips = useMemo(
    () => consolidateRefs(commit.refs, { remoteTags, remoteOnlyTags }),
    [commit.refs, remoteTags, remoteOnlyTags],
  );
  return (
    <div
      onClick={() => onSelect(commit)}
      onContextMenu={(e) =>
        onShowMenu(
          commit,
          (e.target as HTMLElement).closest('[data-tag]')?.getAttribute('data-tag') ?? null,
        )
      }
      style={{ height: rowHeight }}
      // Selected rows get the same emphasis as the WIP row - a primary-tinted
      // band plus a left accent stripe (inset shadow, so the lane gutter still
      // aligns) - so it's unmistakable which commit is shown on the right.
      className={cn(
        'flex cursor-pointer items-center gap-2 pr-3 transition-colors',
        row == null && 'pl-3',
        selected ? 'bg-primary/20 shadow-[inset_3px_0_0_0_var(--primary)]' : 'hover:bg-muted/40',
      )}
    >
      {row != null && (
        <LaneGutter row={row} width={gutter} height={rowHeight} stashLanes={stashLanes} />
      )}
      <Avatar author={commit.author} email={commit.email} src={avatarSrc} />
      {/* Two lines: author + ref chips + time, then sha + subject. */}
      <div className="flex min-w-0 flex-1 flex-col justify-center gap-px">
        <div className="flex items-center gap-1.5">
          <span className="max-w-[45%] shrink-0 truncate text-[length:calc(1em_-_1px)] font-medium text-foreground-muted">
            {commit.author}
          </span>
          <RefChips chips={chips} color={laneCol} measureKey={rowHeight} />
          <span className="w-[24px] shrink-0 text-right font-mono text-[length:calc(1em_-_1.5px)] text-foreground-subtle">
            {relativeShort(new Date(commit.time * 1000), now)}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="w-[46px] shrink-0 font-mono text-[length:calc(1em_-_1.5px)] text-foreground-muted">
            {commit.sha.slice(0, 7)}
          </span>
          {isMerge && <GitMerge className="size-2.5 shrink-0 text-foreground-subtle" />}
          <span
            className={cn(
              'min-w-0 truncate text-[length:calc(1em_-_0.5px)] font-medium',
              isMerge ? 'text-foreground-muted' : 'text-foreground',
            )}
          >
            {commit.subject}
          </span>
        </div>
      </div>
    </div>
  );
});

/**
 * One stash node - a `git stash list` entry hung off the commit it was made
 * from, on its own stash-colored lane. The Archive glyph sits where commits
 * show an avatar; line 1 is the `stash@{N}` pill + time, line 2 the stash
 * message. Clicking selects it (the detail panel renders stash-aware); a
 * right-click opens the shared menu with the stash's own items (apply, pop,
 * drop) - the commit actions don't apply to a stash.
 */
const StashRow = memo(function StashRow({
  stash,
  row,
  stashLanes,
  gutter,
  rowHeight,
  selected,
  now,
  onSelect,
  onShowMenu,
}: {
  stash: GitStash;
  row: GraphRow;
  stashLanes: number[];
  gutter: number;
  rowHeight: number;
  selected: boolean;
  now: number;
  onSelect: (commit: GitCommit | null) => void;
  /** Right-click - the shared context menu shows the stash's items. */
  onShowMenu: (stash: GitStash) => void;
}) {
  return (
    <div
      onClick={() => onSelect(stashToCommit(stash))}
      onContextMenu={() => onShowMenu(stash)}
      style={{ height: rowHeight }}
      className={cn(
        'flex cursor-pointer items-center gap-2 pr-3 transition-colors',
        selected ? 'bg-primary/20 shadow-[inset_3px_0_0_0_var(--primary)]' : 'hover:bg-muted/40',
      )}
    >
      <LaneGutter row={row} width={gutter} height={rowHeight} stash stashLanes={stashLanes} />
      <span className="flex size-[calc(22px*var(--ui-font-scale,1))] shrink-0 items-center justify-center">
        <Archive className="size-[calc(13px*var(--ui-font-scale,1))] text-stash" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col justify-center gap-px">
        <div className="flex items-center gap-1.5">
          <span
            style={lanePillStyle('var(--stash)')}
            className="flex shrink-0 items-center gap-[3px] rounded-full border px-[5px] py-px font-mono text-[length:calc(1em_-_2px)] font-semibold"
          >
            <Archive className="size-[1.1em] shrink-0" />
            {stashRefName(stash)}
          </span>
          <span className="min-w-0 flex-1" />
          <span className="w-[24px] shrink-0 text-right font-mono text-[length:calc(1em_-_1.5px)] text-foreground-subtle">
            {relativeShort(new Date(stash.time * 1000), now)}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="min-w-0 truncate text-[length:calc(1em_-_0.5px)] font-medium text-foreground">
            {stash.message}
          </span>
        </div>
      </div>
    </div>
  );
});

/**
 * The Changes view's commit graph: a toolbar (scope, commit search, totals) over
 * lane-rendered history of all branches, with the working tree as a synthetic
 * "WIP" row above HEAD. Selection lives in changes-view - it drives which panel
 * (working tree vs commit detail) shows on the right. The list is virtualized;
 * only rows in (or near) the viewport are mounted.
 */
export function ChangesGraph({
  selectedSha,
  onSelectCommit,
  onRevealCommit,
}: {
  selectedSha: string | null;
  /** A commit row was clicked (the WIP row reports null = back to the working tree). */
  onSelectCommit: (commit: GitCommit | null) => void;
  /** A reveal request resolved to this commit - select it outright (not a toggle). */
  onRevealCommit: (commit: GitCommit) => void;
}) {
  const git = useGit();
  const { status, log, avatars, extendLog, reveal, ackReveal } = git;
  const now = useNow();
  // Kept per checkout - leaving the Changes tool unmounts the graph.
  const [query, setQuery] = useRememberedState(changesKey(git.cwd, 'graph', 'query'), '');
  // Typing repaints the input at urgent priority; the list filters at
  // deferred priority, so keystrokes never wait on a few hundred rows.
  const deferredQuery = useDeferredValue(query);
  // New-branch dialog opened from a commit's context menu - that commit is the
  // start point. `branchFrom` stays set while the dialog animates out.
  const [branchFrom, setBranchFrom] = useState<GitCommit | null>(null);
  const [newBranchOpen, setNewBranchOpen] = useState(false);
  // New-tag dialog opened the same way; `tagAt` is the commit it points at.
  const [tagAt, setTagAt] = useState<GitCommit | null>(null);
  const [newTagOpen, setNewTagOpen] = useState(false);
  // Reset dialog, opened the same way; `resetTo` is the commit the branch moves to.
  const [resetTo, setResetTo] = useState<GitCommit | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  // The commit the shared context menu was opened on. One Radix menu for the
  // whole list - a menu root per row was a real chunk of the mount cost.
  const [menuCommit, setMenuCommit] = useState<GitCommit | null>(null);
  // Rows track the app font size (the graph is app-font chrome now, not diff):
  // the design's 40px two-line row at the default size, ±3px per scaled px
  // (two text lines grow together). The lane SVG needs the height as a number,
  // so we scale the base size in JS to match the
  // `text-[…calc(11px*var(--ui-font-scale))]` base set on the Changes roots.
  const fontSize = CHANGES_BASE_FONT_SIZE * useAppFontScale();
  const rowHeight = GRAPH_ROW_HEIGHT + (fontSize - CHANGES_BASE_FONT_SIZE) * 3;

  const commits = useMemo(() => log?.commits ?? [], [log]);
  const layout = useMemo(() => computeGraph(commits), [commits]);
  // Stash nodes hang off their parent commits as extra rows (refs load in
  // parallel with the log - until they arrive the graph is just commits).
  const stashes = git.refs?.stashes;
  const stashed = useMemo(
    () => insertStashRows(commits, layout, stashes ?? []),
    [commits, layout, stashes],
  );
  const laneBySha = useMemo(() => {
    const m = new Map<string, number>();
    commits.forEach((c, i) => m.set(c.sha, layout.rows[i].lane));
    return m;
  }, [commits, layout]);

  const dirtyCounts = useMemo(() => {
    const counts = { adds: 0, mods: 0, dels: 0 };
    for (const f of status?.files ?? []) {
      const letter = f.untracked ? 'A' : f.worktree !== ' ' ? f.worktree : f.index;
      if (letter === 'A' || letter === '?') counts.adds++;
      else if (letter === 'D') counts.dels++;
      else counts.mods++;
    }
    return counts;
  }, [status]);
  const dirty = (status?.files.length ?? 0) > 0;

  // While a merge/rebase/cherry-pick is paused on conflicts, pin a warning
  // banner above the graph so the resolver is always one click away - clicking
  // it asks changes-view to open the merge view on the first conflicted file
  // (the same path the dock's branch-drop merge takes via the nonce).
  const conflictCount = status?.files.filter((f) => f.conflicted).length ?? 0;
  const mergeMsg = status?.mergeMsg ?? null;

  // The working tree ("WIP") row. When HEAD is the newest loaded commit it sits
  // directly above HEAD, linked dot-to-dot (HEAD then draws its top half-line).
  // When another branch is ahead, HEAD is buried further down the list - rather
  // than tuck the WIP row down there where it needs scrolling to find, pin it to
  // the very top as a standalone row. Purely a display reorder; no git state moves.
  const displayRows = useMemo<DisplayRow[]>(() => {
    const rows: DisplayRow[] = stashed.entries.map((e) =>
      e.kind === 'commit'
        ? { kind: 'commit', row: e.row, commit: commits[e.index], stashLanes: e.stashLanes }
        : { kind: 'stash', row: e.row, stash: e.stash, stashLanes: e.stashLanes },
    );
    if (!dirty || !log?.headSha) return rows;
    const headIdx = rows.findIndex((r) => r.kind === 'commit' && r.commit.sha === log.headSha);
    if (headIdx === -1) return rows;
    const headRow = rows[headIdx].row;
    if (headIdx === 0) {
      return [
        { kind: 'wip', row: wipRowFor(headRow) },
        { ...rows[0], row: { ...headRow, fromTop: true } },
        ...rows.slice(1),
      ];
    }
    // HEAD is buried - under its own stash rows, or a branch that's ahead: pin
    // WIP to the very top, then run HEAD's lane from the WIP dot straight down
    // through every row above HEAD to HEAD itself, so the branch line visibly
    // follows the uncommitted-changes dot.
    const linked: DisplayRow[] = rows.map((r, i) => {
      if (i > headIdx) return r;
      if (i === headIdx) return { ...r, row: { ...r.row, fromTop: true } };
      return { ...r, row: carryLaneThrough(r.row, headRow.lane) };
    });
    // When only HEAD's own stashes sit above it, the lanes alive at their top
    // edge visibly continue up through the WIP row (stopping them one row
    // short reads as a gap); the branch-ahead case keeps the plain top row.
    const wip = rows.slice(0, headIdx).every((r) => r.kind === 'stash')
      ? {
          ...wipTopRowFor(headRow),
          through: rows[0].row.through.filter((lane) => lane !== headRow.lane),
        }
      : wipTopRowFor(headRow);
    return [{ kind: 'wip', row: wip }, ...linked];
  }, [stashed, commits, dirty, log?.headSha]);

  // Substring search across subject/author/sha - results render flat (the lane
  // graph only makes sense on the contiguous history).
  const filter = deferredQuery.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      filter
        ? commits.filter(
            (c) =>
              c.subject.toLowerCase().includes(filter) ||
              c.author.toLowerCase().includes(filter) ||
              c.sha.startsWith(filter),
          )
        : null,
    [commits, filter],
  );

  const gw = gutterWidth(stashed.maxLanes);

  // Provider picture for a commit: by sha (pushed) or by author email (local).
  const avatarFor = (commit: GitCommit): string | null =>
    avatars?.bySha[commit.sha] ?? avatars?.byEmail[commit.email.toLowerCase()] ?? null;

  const items: ListItem[] = useMemo(
    () => (filtered ? filtered.map((c) => ({ kind: 'search' as const, commit: c })) : displayRows),
    [filtered, displayRows],
  );

  // More history exists beyond the loaded window (logTotal counts the same
  // scope the log loads). The search only covers loaded commits.
  const hasMore =
    !filtered && git.logTotal != null && commits.length > 0 && commits.length < git.logTotal;

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    // One extra row when more can load: the sentinel that grows the window.
    count: items.length + (hasMore ? 1 : 0),
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 16,
  });
  // Rows are uniform; when the font-size setting changes their height, drop
  // the virtualizer's cached measurements.
  useEffect(() => {
    virtualizer.measure();
  }, [rowHeight, virtualizer]);

  // Infinite history: when the sentinel scrolls into view, double the log
  // window (provider no-ops while the previous growth is still loading).
  const virtualItems = virtualizer.getVirtualItems();
  useEffect(() => {
    if (!hasMore) return;
    const last = virtualItems[virtualItems.length - 1];
    if (last && last.index >= items.length) extendLog();
  }, [virtualItems, items.length, hasMore, extendLog]);

  // Restore the scope's scroll position on mount, remember it on unmount -
  // the graph unmounts whenever a diff/merge view takes the content area.
  const scrollKey = `${git.cwd ?? ''} ${git.graphRef ?? ''}`;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const saved = scrollMemory.get(scrollKey);
    if (saved) el.scrollTop = saved;
    return () => {
      scrollMemory.set(scrollKey, el.scrollTop);
    };
  }, [scrollKey]);

  // A reveal request (a commit just landed, or a tag click in the dock): once
  // the target commit is in the loaded window, scroll its row into view and
  // select it. While the window is still growing toward it, just wait for the
  // next log. Selecting goes through onRevealCommit, not the row-click handler:
  // this effect can run twice for one request (it re-runs on mount, and the
  // graph mounts fresh when the reveal closed an open diff), and the click
  // handler toggles - the second run would drop the selection again.
  useEffect(() => {
    if (!reveal) return;
    if (filter) {
      setQuery(''); // the flat search list hides the graph rows
      return;
    }
    const idx = displayRows.findIndex(
      (r) =>
        (r.kind === 'commit' && r.commit.sha === reveal.sha) ||
        (r.kind === 'stash' && r.stash.sha === reveal.sha),
    );
    if (idx === -1) return;
    virtualizer.scrollToIndex(idx, { align: 'center' });
    const row = displayRows[idx];
    if (row.kind === 'commit') onRevealCommit(row.commit);
    else if (row.kind === 'stash') onRevealCommit(stashToCommit(row.stash));
    ackReveal();
  }, [reveal, filter, displayRows, virtualizer, onRevealCommit, ackReveal, setQuery]);

  // The tag pill the menu was opened on (null = a plain commit right-click):
  // the shared content then shows the tag's items instead of the commit's.
  const [menuTag, setMenuTag] = useState<string | null>(null);
  // The stash node the menu was opened on (null = a commit or tag menu).
  const [menuStash, setMenuStash] = useState<GitStash | null>(null);
  const showMenuFor = useCallback((commit: GitCommit, tag: string | null) => {
    setMenuCommit(commit);
    setMenuTag(tag);
    setMenuStash(null);
  }, []);
  const showStashMenu = useCallback((stash: GitStash) => {
    setMenuStash(stash);
    setMenuTag(null);
  }, []);
  // What HEAD contains among the loaded commits - it decides Cherry-pick vs
  // Revert on the commit menu (lib/git/history-actions.ts).
  const ancestry = useMemo(() => headAncestry(commits, log?.headSha ?? null), [commits, log]);
  // A graph soloed on a branch HEAD is not on never loads HEAD's history, so
  // the walk above knows nothing: ask git about the right-clicked commit.
  const headSha = log?.headSha ?? null;
  const headLoaded = headSha != null && ancestry.has(headSha);
  const [asked, setAsked] = useState<{ sha: string; contained: boolean | null } | null>(null);
  const { commitInHead } = git;
  useEffect(() => {
    if (!menuCommit || headLoaded || !headSha) return;
    let alive = true;
    setAsked({ sha: menuCommit.sha, contained: null });
    void commitInHead(menuCommit.sha).then((contained) => {
      if (alive) setAsked({ sha: menuCommit.sha, contained });
    });
    return () => {
      alive = false;
    };
  }, [menuCommit, headLoaded, headSha, commitInHead]);
  const menuActions = menuCommit
    ? commitMenuActions(menuCommit, {
        headSha,
        ancestry,
        status,
        busy: git.busy != null,
        ...(headLoaded
          ? {}
          : { contained: asked?.sha === menuCommit.sha ? asked.contained : null }),
      })
    : null;
  const branchName = status?.repo && !status.detached ? status.branch : null;
  const remoteTagNames = useMemo(
    () => (git.remoteTags ? new Set(git.remoteTags.map((t) => t.name)) : undefined),
    [git.remoteTags],
  );
  const remoteOnlyBySha = useMemo(
    () =>
      git.remoteTags && git.refs?.repo ? remoteOnlyTagsBySha(git.remoteTags, git.refs.tags) : null,
    [git.remoteTags, git.refs],
  );

  const branches = git.refs?.branches ?? [];

  return (
    <div className="flex min-w-0 flex-1 flex-col bg-background">
      {/* Toolbar */}
      <div className="flex h-[38px] shrink-0 items-center gap-2 border-b border-border px-3">
        {/* Scope: all branches, or one branch's history (solo). */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              title="Choose which history the graph shows"
              className="flex max-w-56 shrink-0 items-center gap-1.5 rounded-md border border-border bg-input px-2.5 py-[5px] outline-none transition-colors hover:border-border-strong"
            >
              <GitBranch className="size-3 shrink-0 text-primary" />
              <span className="truncate font-mono text-[length:calc(11px*var(--ui-font-scale,1))] font-medium text-foreground">
                {git.graphRef ?? 'All branches'}
              </span>
              <ChevronDown className="size-[11px] shrink-0 text-foreground-muted" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-80 w-56 overflow-y-auto">
            <DropdownMenuItem
              onSelect={() => git.setGraphRef(null)}
              className="font-mono text-[length:calc(11px*var(--ui-font-scale,1))]"
            >
              <span className="min-w-0 flex-1 truncate">All branches</span>
              {git.graphRef === null && <Check className="size-3 text-primary" />}
            </DropdownMenuItem>
            {branches.slice(0, DROPDOWN_BRANCH_CAP).map((b) => (
              <DropdownMenuItem
                key={b.name}
                onSelect={() => git.setGraphRef(b.name)}
                className="font-mono text-[length:calc(11px*var(--ui-font-scale,1))]"
              >
                <GitBranch className="size-3 text-foreground-muted" />
                <span className="min-w-0 flex-1 truncate">{b.name}</span>
                {git.graphRef === b.name && <Check className="size-3 text-primary" />}
              </DropdownMenuItem>
            ))}
            {branches.length > DROPDOWN_BRANCH_CAP && (
              <p className="px-2 py-1.5 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
                +{branches.length - DROPDOWN_BRANCH_CAP} more - solo one via the filter in the
                Changes panel
              </p>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="flex w-[200px] shrink-0 items-center gap-1.5 rounded-md border border-border bg-input px-2.5 py-[5px]">
          <Search className="size-3 shrink-0 text-foreground-muted" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search commits…"
            spellCheck={false}
            className="w-full bg-transparent font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground outline-none placeholder:text-foreground-muted"
          />
        </div>
        <div className="min-w-0 flex-1" />
        {git.logTotal != null && (
          <span className="shrink-0 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
            {commits.length < git.logTotal
              ? `${commits.length} of ${git.logTotal} commits`
              : `${git.logTotal} commits`}
          </span>
        )}
      </div>

      {/* Merge-conflict banner - pinned (doesn't scroll with the list) so the
          resolver stays reachable however far the user has scrolled. */}
      {conflictCount > 0 && (
        <button
          type="button"
          onClick={() => git.requestMergeView()}
          title="Open the merge resolver for the conflicted files"
          className="flex h-8 shrink-0 items-center gap-2 border-b border-warning/25 bg-warning/10 px-3 text-left transition-colors hover:bg-warning/[0.16]"
        >
          <TriangleAlert className="size-3.5 shrink-0 text-warning" />
          {stoppedLabel(status?.operation) && (
            <>
              <span className="shrink-0 font-medium text-foreground">
                {stoppedLabel(status?.operation)}
              </span>
              <span className="shrink-0 text-foreground-subtle">·</span>
            </>
          )}
          <span className="shrink-0 font-medium text-foreground">
            {conflictCount} file conflict{conflictCount === 1 ? '' : 's'}
          </span>
          {mergeMsg && (
            <>
              <span className="shrink-0 text-foreground-subtle">·</span>
              <span className="min-w-0 truncate text-foreground-muted">{mergeMsg}</span>
            </>
          )}
          <span className="min-w-0 flex-1" />
          <span className="flex shrink-0 items-center gap-0.5 rounded-full border border-warning/30 bg-warning/15 px-2 py-px font-mono text-[length:calc(1em_-_1px)] font-semibold text-warning">
            Resolve conflicts
            <ChevronRight className="size-3" />
          </span>
        </button>
      )}

      {/* First-push prompt - where should this upstream-less branch push to?
          Keyed by branch so reopening for another branch resets its fields. */}
      {git.pushPrompt != null && (
        <PushUpstreamBanner key={git.pushPrompt.branch} branch={git.pushPrompt.branch} />
      )}

      {/* Commit list (virtualized) */}
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
        {git.loadingHistory && !log ? (
          <p className="px-4 py-3 font-mono text-[length:calc(1em_-_1px)] text-foreground-subtle">
            Loading history…
          </p>
        ) : log && log.commits.length === 0 ? (
          <p className="px-4 py-3 font-mono text-[length:calc(1em_-_1px)] text-foreground-subtle">
            No commits yet - make the first one from the panel on the right.
          </p>
        ) : filtered && filtered.length === 0 ? (
          <p className="px-4 py-3 font-mono text-[length:calc(1em_-_1px)] text-foreground-subtle">
            No commits match “{query.trim()}”.
          </p>
        ) : (
          <ContextMenu>
            <ContextMenuTrigger asChild>
              <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
                {virtualItems.map((vi) => {
                  const wrap: CSSProperties = {
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    right: 0,
                    height: vi.size,
                    transform: `translateY(${vi.start}px)`,
                  };
                  if (vi.index >= items.length) {
                    return (
                      <div key="more" style={wrap} className="flex items-center pl-3">
                        <span className="font-mono text-[length:calc(1em_-_1px)] text-foreground-subtle">
                          Loading more commits…
                        </span>
                      </div>
                    );
                  }
                  const item = items[vi.index];
                  if (!item) return null;
                  if (item.kind === 'wip') {
                    return (
                      <div key="wip" style={wrap}>
                        <div
                          title="Uncommitted changes - click to show the working tree on the right"
                          onClick={() => onSelectCommit(null)}
                          // The WIP row has no commit actions - keep the
                          // shared menu (and the browser's) from opening.
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                          }}
                          style={{ height: rowHeight }}
                          // Emphasized: a tinted band + a left accent stripe (via
                          // inset shadow, so the lane gutter still aligns with the
                          // commit rows below) mark the working tree apart from
                          // history.
                          className={cn(
                            'flex cursor-pointer items-center gap-2 pr-3 shadow-[inset_3px_0_0_0_var(--primary)] transition-colors',
                            selectedSha === null
                              ? 'bg-primary/20'
                              : 'bg-primary/[0.08] hover:bg-primary/15',
                          )}
                        >
                          <LaneGutter row={item.row} width={gw} height={rowHeight} wip />
                          {/* Two lines, mirroring commit rows minus avatar and
                              author (it's always you): WIP badges + "now", then
                              the message flush left (no sha). */}
                          <div className="flex min-w-0 flex-1 flex-col justify-center gap-px">
                            <div className="flex items-center gap-1.5">
                              <span className="shrink-0 rounded-full bg-primary px-[6px] py-px font-mono text-[length:calc(1em_-_2px)] font-bold text-primary-foreground shadow-sm">
                                {'// WIP'}
                              </span>
                              <span className="flex shrink-0 items-center gap-[5px] font-mono text-[length:calc(1em_-_2px)] font-bold">
                                {dirtyCounts.adds > 0 && (
                                  <span className="text-success">+{dirtyCounts.adds}</span>
                                )}
                                {dirtyCounts.mods > 0 && (
                                  <span className="text-warning">~{dirtyCounts.mods}</span>
                                )}
                                {dirtyCounts.dels > 0 && (
                                  <span className="text-destructive">−{dirtyCounts.dels}</span>
                                )}
                              </span>
                              <span className="min-w-0 flex-1" />
                              <span className="w-[24px] shrink-0 text-right font-mono text-[length:calc(1em_-_1.5px)] text-foreground-subtle">
                                now
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <span className="min-w-0 truncate text-[length:calc(1em_-_0.5px)] font-semibold text-foreground">
                                Uncommitted changes
                              </span>
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  }
                  if (item.kind === 'stash') {
                    return (
                      <div key={`stash-${item.stash.sha}`} style={wrap}>
                        <StashRow
                          stash={item.stash}
                          row={item.row}
                          stashLanes={item.stashLanes}
                          gutter={gw}
                          rowHeight={rowHeight}
                          selected={selectedSha === item.stash.sha}
                          now={now}
                          onSelect={onSelectCommit}
                          onShowMenu={showStashMenu}
                        />
                      </div>
                    );
                  }
                  const commit = item.commit;
                  return (
                    <div key={commit.sha} style={wrap}>
                      <CommitRow
                        commit={commit}
                        row={item.kind === 'commit' ? item.row : null}
                        gutter={gw}
                        rowHeight={rowHeight}
                        selected={selectedSha === commit.sha}
                        laneCol={laneColor(laneBySha.get(commit.sha) ?? 0)}
                        avatarSrc={avatarFor(commit)}
                        now={now}
                        stashLanes={item.kind === 'commit' ? item.stashLanes : undefined}
                        onSelect={onSelectCommit}
                        onShowMenu={showMenuFor}
                        remoteTags={remoteTagNames}
                        remoteOnlyTags={remoteOnlyBySha?.get(commit.sha)}
                      />
                    </div>
                  );
                })}
              </div>
            </ContextMenuTrigger>
            <ContextMenuContent>
              {menuStash ? (
                <StashMenuItems stash={menuStash} />
              ) : menuTag ? (
                <TagMenuItems name={menuTag} />
              ) : (
                <>
                  <ContextMenuItem
                    disabled={git.busy != null || menuCommit == null}
                    onSelect={() => {
                      if (!menuCommit) return;
                      setBranchFrom(menuCommit);
                      setNewBranchOpen(true);
                    }}
                  >
                    <GitBranchPlus />
                    New branch from here…
                  </ContextMenuItem>
                  <ContextMenuItem
                    disabled={git.busy != null || menuCommit == null}
                    // Deferred so the menu releases its body pointer-events lock
                    // before the modal mounts (see the dock panel's items).
                    onSelect={() => {
                      if (!menuCommit) return;
                      setTagAt(menuCommit);
                      setTimeout(() => setNewTagOpen(true), 0);
                    }}
                  >
                    <Tag />
                    New tag from here…
                  </ContextMenuItem>
                  {menuCommit && menuActions && (
                    <>
                      <ContextMenuSeparator />
                      {menuActions.cherryPick && (
                        <ContextMenuItem
                          disabled={menuActions.blocked != null}
                          title={menuActions.blocked ?? undefined}
                          onSelect={() => void git.cherryPick(menuCommit.sha)}
                        >
                          <Cherry />
                          {`Cherry-pick onto ${branchName ?? 'HEAD'}`}
                        </ContextMenuItem>
                      )}
                      {menuActions.revert && (
                        <ContextMenuItem
                          disabled={menuActions.blocked != null}
                          title={menuActions.blocked ?? undefined}
                          onSelect={() => void git.revert(menuCommit.sha)}
                        >
                          <Undo2 />
                          Revert commit
                        </ContextMenuItem>
                      )}
                      {menuActions.reset && branchName && (
                        <ContextMenuItem
                          disabled={menuActions.blocked != null}
                          title={menuActions.blocked ?? undefined}
                          onSelect={() => {
                            setResetTo(menuCommit);
                            setTimeout(() => setResetOpen(true), 0);
                          }}
                        >
                          <RotateCcw />
                          {`Reset ${branchName} to here…`}
                        </ContextMenuItem>
                      )}
                    </>
                  )}
                </>
              )}
            </ContextMenuContent>
          </ContextMenu>
        )}
      </div>

      <NewBranchDialog
        open={newBranchOpen}
        onOpenChange={setNewBranchOpen}
        from={branchFrom ? { label: branchFrom.sha.slice(0, 7), detail: branchFrom.subject } : null}
        onCreate={(name, switchTo) => void git.createBranch(name, switchTo, branchFrom?.sha)}
      />
      {branchName && (
        <ResetDialog
          open={resetOpen}
          onOpenChange={setResetOpen}
          branch={branchName}
          target={resetTo?.sha.slice(0, 7) ?? ''}
          leaving={resetTo ? commitsLeaving(commits, log?.headSha ?? null, resetTo.sha) : null}
          // `reset --hard` leaves untracked files alone - they are not lost.
          uncommitted={status?.files.filter((f) => !f.untracked).length ?? 0}
          onReset={(mode) => {
            if (resetTo) void git.reset(resetTo.sha, mode);
          }}
        />
      )}
      <NewTagDialog
        open={newTagOpen}
        onOpenChange={setNewTagOpen}
        at={tagAt ? { label: tagAt.sha.slice(0, 7), detail: tagAt.subject } : null}
        existing={git.refs?.tags ?? []}
        pushRemote={git.tagRemote}
        onCreate={(name, message, push) => void git.createTag(name, message, tagAt?.sha, push)}
      />
    </div>
  );
}
