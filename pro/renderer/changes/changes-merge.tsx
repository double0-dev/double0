import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';
import {
  ArrowLeft,
  Ban,
  Check,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Plus,
  RotateCcw,
  X,
} from 'lucide-react';
import { Checkbox } from '@renderer/components/ui/checkbox';
import { confirmDialog } from '@renderer/components/ui/confirm-dialog';
import { TokenText } from './token-text';
import { useGit } from './git-context';
import {
  forgetMergeProgress,
  mergeProgressKey,
  recallMergeProgress,
  rememberMergeProgress,
} from './merge-picks-memory';
import { useChangesFontStyle } from './font';
import { diffLanguageForPath, highlightLines, type HlToken } from './diff-highlight';
import { onMonacoLoaded } from '@renderer/lib/monaco/monaco-loaded';
import type { GitConflict } from '@renderer/lib/git/types';
import { fileGlyph, letterClass } from '@renderer/lib/git/glyphs';
import {
  buildOutput,
  chunkOutput,
  computeMerge,
  EMPTY_RESOLUTION,
  isPicked,
  isResolved,
  joinDoc,
  sideTaken,
  splitDoc,
  withPick,
  withSide,
  type MergeChunk,
  type MergeResolution,
  type MergeSide,
} from './merge3';
import { DIFF_CANVAS } from './diff-layout';
import { cn } from '@renderer/lib/utils';

/** Per-side styling (A = ours/HEAD in cyan, B = incoming in amber) over the
 * merge-a/merge-b tokens in globals.css. */
const SIDE_STYLES: Record<
  MergeSide,
  {
    badge: string;
    bar: string;
    bg: string;
    bgPicked: string;
    bgFiller: string;
    bgAuto: string;
    bgOut: string;
    text: string;
    checkOn: string;
    checkOff: string;
  }
> = {
  a: {
    badge: 'border-merge-a text-merge-a',
    bar: 'border-merge-a',
    bg: 'bg-merge-a/[0.08]',
    bgPicked: 'bg-merge-a/[0.22]',
    bgFiller: 'bg-merge-a/[0.04]',
    bgAuto: 'bg-merge-a/[0.05]',
    bgOut: 'bg-merge-a/[0.10]',
    text: 'text-merge-a',
    checkOn: 'border-merge-a bg-merge-a text-background',
    checkOff: 'border-merge-a/70 bg-transparent',
  },
  b: {
    badge: 'border-merge-b text-merge-b',
    bar: 'border-merge-b',
    bg: 'bg-merge-b/[0.08]',
    bgPicked: 'bg-merge-b/[0.22]',
    bgFiller: 'bg-merge-b/[0.04]',
    bgAuto: 'bg-merge-b/[0.05]',
    bgOut: 'bg-merge-b/[0.10]',
    text: 'text-merge-b',
    checkOn: 'border-merge-b bg-merge-b text-background',
    checkOff: 'border-merge-b/70 bg-transparent',
  },
};

const ROW = 'h-[calc(1em_+_8px)]';

type LoadState =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'binary' }
  | { phase: 'ready'; conflict: GitConflict };

/** One aligned row of the A|B panes: a chunk renders max(aLen, bLen) rows
 * (at least one for conflicts, so an empty side still shows its block). */
type PaneRow = {
  chunk: MergeChunk;
  chunkIndex: number;
  /** Row offset within the chunk; 0 hosts the chunk checkbox. */
  offset: number;
  a: number | null;
  b: number | null;
};

function chunkPaneRows(chunk: MergeChunk, chunkIndex: number): PaneRow[] {
  const aLen = chunk.aEnd - chunk.aStart;
  const bLen = chunk.bEnd - chunk.bStart;
  const count = Math.max(aLen, bLen, chunk.kind === 'conflict' ? 1 : 0);
  const rows: PaneRow[] = [];
  for (let offset = 0; offset < count; offset++) {
    rows.push({
      chunk,
      chunkIndex,
      offset,
      a: offset < aLen ? chunk.aStart + offset : null,
      b: offset < bLen ? chunk.bStart + offset : null,
    });
  }
  return rows;
}

function Notice({ children }: { children: string }) {
  return (
    <div className="flex flex-1 items-center justify-center px-6 py-8 text-center">
      <span className="font-mono text-[length:calc(11px*var(--ui-font-scale,1))] leading-snug text-foreground-muted">
        {children}
      </span>
    </div>
  );
}

function PaneHeader({
  side,
  label,
  op,
  checked,
  onCheckedChange,
}: {
  side: MergeSide;
  label: string;
  /** The paused operation, shown as a pill on the incoming side. */
  op?: GitConflict['op'];
  checked: boolean;
  onCheckedChange: (on: boolean) => void;
}) {
  const s = SIDE_STYLES[side];
  return (
    <div className="flex h-[30px] min-w-0 flex-1 items-center gap-2 px-3">
      <Checkbox
        checked={checked}
        onCheckedChange={onCheckedChange}
        aria-label={`Take side ${side.toUpperCase()} for all conflicts`}
        title={`Take side ${side.toUpperCase()} for all conflicts`}
        className={cn('size-[14px]', checked ? s.checkOn : s.checkOff)}
      />
      <span
        className={cn(
          'flex size-4 shrink-0 items-center justify-center rounded-[3px] border font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-bold',
          s.badge,
        )}
      >
        {side === 'a' ? 'A' : 'B'}
      </span>
      <span
        className={cn(
          'min-w-0 truncate font-mono text-[length:calc(11px*var(--ui-font-scale,1))] font-medium',
          s.text,
        )}
      >
        {label}
      </span>
      {op && (
        <span className="shrink-0 rounded-sm bg-muted px-1.5 py-px font-mono text-[length:calc(9px*var(--ui-font-scale,1))] font-medium text-foreground-muted">
          {op}
        </span>
      )}
    </div>
  );
}

function PaneCell({
  row,
  side,
  lines,
  tokens,
  res,
  taken,
  onToggleSide,
  onTogglePick,
  registerConflictRef,
}: {
  row: PaneRow;
  side: MergeSide;
  /** This side's full document. */
  lines: string[];
  /** This side's syntax tokens by line (null until Monaco has colored it). */
  tokens: HlToken[][] | null;
  res: MergeResolution | undefined;
  /** Whether this side of the chunk is fully taken (the chunk checkbox). */
  taken: boolean;
  onToggleSide: (chunkIndex: number, chunk: MergeChunk, side: MergeSide, on: boolean) => void;
  onTogglePick: (chunkIndex: number, side: MergeSide, line: number) => void;
  /** Set on pane A so conflict navigation can scroll to a chunk's first row. */
  registerConflictRef?: (ordinal: number, el: HTMLDivElement | null) => void;
}) {
  const { chunk, chunkIndex, offset } = row;
  const line = side === 'a' ? row.a : row.b;
  const text = line != null ? lines[line] : null;
  const lineTokens = line != null ? tokens?.[line] : undefined;
  const s = SIDE_STYLES[side];

  if (chunk.kind === 'conflict') {
    const picked = line != null && isPicked(res, side, line);
    const first = offset === 0;
    const sideEmpty = (side === 'a' ? chunk.aEnd - chunk.aStart : chunk.bEnd - chunk.bStart) === 0;
    return (
      <div
        ref={
          first && registerConflictRef ? (el) => registerConflictRef(chunk.conflict, el) : undefined
        }
        className={cn(
          'flex items-center border-l-2',
          ROW,
          s.bar,
          picked ? s.bgPicked : line != null ? s.bg : s.bgFiller,
        )}
      >
        <span className="flex w-7 shrink-0 items-center justify-center">
          {first && (
            <Checkbox
              checked={taken}
              onCheckedChange={(on) => onToggleSide(chunkIndex, chunk, side, on)}
              aria-label={`Take all ${side.toUpperCase()} lines of conflict ${chunk.conflict + 1}`}
              className={cn('size-[13px]', taken ? s.checkOn : s.checkOff)}
            />
          )}
        </span>
        <span className="w-11 shrink-0 pr-1 text-right font-mono text-foreground-subtle">
          {line != null ? line + 1 : ''}
        </span>
        <span className="flex w-6 shrink-0 items-center justify-center">
          {line != null && (
            <button
              type="button"
              aria-label={picked ? 'Remove line from output' : 'Add line to output'}
              title={picked ? 'Remove line from output' : 'Add line to output'}
              onClick={() => onTogglePick(chunkIndex, side, line)}
              className={cn(
                'flex size-[15px] items-center justify-center rounded-sm border transition-colors',
                picked ? s.checkOn : cn('border-transparent hover:border-current', s.text),
              )}
            >
              {picked ? (
                <Check className="size-[10px]" strokeWidth={3} />
              ) : (
                <Plus className="size-[11px]" />
              )}
            </button>
          )}
        </span>
        {text != null ? (
          <span className="whitespace-pre pr-4 font-mono text-foreground">
            <TokenText text={text} tokens={lineTokens} />
          </span>
        ) : first && sideEmpty ? (
          <span className="pr-4 font-mono text-[length:calc(1em_-_1px)] italic text-foreground-subtle">
            no lines - this side deleted the region
          </span>
        ) : null}
      </div>
    );
  }

  if (line == null) {
    // Alignment filler opposite the longer side of a same-length-mismatched
    // auto chunk (same chunks never get here).
    return <div className={cn('bg-muted/45', ROW)} />;
  }
  const auto = chunk.kind === 'auto' && chunk.origin !== 'both';
  const autoTaken = auto && chunk.origin === side;
  return (
    <div
      className={cn(
        'flex items-center border-l-2 border-transparent',
        ROW,
        autoTaken && s.bgAuto,
        auto && !autoTaken && 'opacity-45',
      )}
    >
      <span className="w-7 shrink-0" />
      <span className="w-11 shrink-0 pr-1 text-right font-mono text-foreground-subtle">
        {line + 1}
      </span>
      <span className="w-6 shrink-0" />
      <span
        className={cn(
          'whitespace-pre pr-4 font-mono',
          chunk.kind === 'same' ? 'text-foreground-muted' : 'text-foreground',
        )}
      >
        <TokenText text={lines[line]} tokens={lineTokens} />
      </span>
    </div>
  );
}

type PaneChunkProps = {
  chunk: MergeChunk;
  chunkIndex: number;
  side: MergeSide;
  lines: string[];
  tokens: HlToken[][] | null;
  res: MergeResolution | undefined;
  onToggleSide: (chunkIndex: number, chunk: MergeChunk, side: MergeSide, on: boolean) => void;
  onTogglePick: (chunkIndex: number, side: MergeSide, line: number) => void;
  registerConflictRef?: (ordinal: number, el: HTMLDivElement | null) => void;
};

/** One chunk's rows in one pane. Memoized per chunk: a pick changes only its
 * own chunk's `res`, so it re-renders that chunk alone - re-rendering every
 * row of both documents per click froze the view on a large file. */
const PaneChunk = memo(function PaneChunk({ chunk, chunkIndex, ...rest }: PaneChunkProps) {
  const rows = useMemo(() => chunkPaneRows(chunk, chunkIndex), [chunk, chunkIndex]);
  const taken = chunk.kind === 'conflict' && sideTaken(rest.res, chunk, rest.side);
  return (
    <>
      {rows.map((row) => (
        <PaneCell key={row.offset} row={row} taken={taken} {...rest} />
      ))}
    </>
  );
});

/** One output-pane line. Its number is a CSS counter (reset on the output canvas), so a
 * pick that inserts lines never re-renders the rows below it. */
function OutputLine({
  text,
  origin,
  tokens,
}: {
  text: string;
  origin: MergeSide | 'both' | null;
  tokens: HlToken[] | undefined;
}) {
  return (
    <div
      className={cn(
        'flex items-center border-l-2 [counter-increment:merge-output]',
        ROW,
        origin === 'a' || origin === 'b'
          ? cn(SIDE_STYLES[origin].bar, SIDE_STYLES[origin].bgOut)
          : 'border-transparent',
      )}
    >
      <span className="w-11 shrink-0 pr-1 text-right font-mono text-foreground-subtle before:content-[counter(merge-output)]" />
      <span className="w-3 shrink-0" />
      <span
        className={cn(
          'whitespace-pre pr-4 font-mono',
          origin == null ? 'text-foreground-muted' : 'text-foreground',
        )}
      >
        <TokenText text={text} tokens={tokens} />
      </span>
    </div>
  );
}

/** One chunk's share of the output, memoized per chunk like PaneChunk. */
const OutputChunk = memo(function OutputChunk({
  chunk,
  chunkIndex,
  a,
  b,
  res,
  tokens,
  onGapClick,
}: {
  chunk: MergeChunk;
  chunkIndex: number;
  a: string[];
  b: string[];
  res: MergeResolution | undefined;
  tokens: { a: HlToken[][] | null; b: HlToken[][] | null } | null;
  onGapClick: (conflict: number) => void;
}) {
  const rows = useMemo(
    () => chunkOutput(chunk, chunkIndex, a, b, res),
    [chunk, chunkIndex, a, b, res],
  );
  return (
    <>
      {rows.map((row) =>
        row.kind === 'line' ? (
          <OutputLine
            key={`${row.side}:${row.line}`}
            text={row.text}
            origin={row.origin}
            tokens={(row.side === 'a' ? tokens?.a : tokens?.b)?.[row.line]}
          />
        ) : (
          <button
            key="gap"
            type="button"
            onClick={() => onGapClick(row.conflict)}
            className={cn(
              'flex w-full items-center gap-2 border-l-2 border-warning bg-warning/[0.08] pl-11 text-left transition-colors hover:bg-warning/[0.14]',
              ROW,
            )}
          >
            <CircleAlert className="size-[11px] shrink-0 text-warning" />
            <span className="font-mono text-[length:calc(1em_-_1px)] text-warning">
              Unresolved conflict {row.conflict + 1} - take lines from A / B above
            </span>
          </button>
        ),
      )}
    </>
  );
});

/**
 * Merge-conflict resolver for one unmerged file: the two sides
 * aligned A|B on top (conflicts highlighted per side, whole-hunk checkboxes,
 * per-line +/− picks), the output document building underneath, and Save
 * writing the result to the worktree and staging it. Data comes from the index
 * stages (git:conflict) - loaded once per file, so picks survive repo refreshes;
 * changes-view.tsx closes the view when the file stops being conflicted.
 */
/** The merge view's panels; their sizes are remembered under `changes-merge`. */
const MERGE_PANELS = ['panes', 'output'];

export function ChangesMerge({ path, onClose }: { path: string; onClose: () => void }) {
  const git = useGit();
  const mergeLayout = useDefaultLayout({ id: 'changes-merge', panelIds: MERGE_PANELS });
  const { status, loadConflict } = git;
  const [state, setState] = useState<LoadState>({ phase: 'loading' });
  const [resolutions, setResolutions] = useState<ReadonlyMap<number, MergeResolution>>(new Map());
  const [current, setCurrent] = useState(0);
  const [saveError, setSaveError] = useState<string | null>(null);
  // The Changes font setting applies to the code (panes + output) only; the
  // toolbar and pane headers stay on the app font, as in the diff view.
  const fontStyle = useChangesFontStyle();

  // Unsaved picks outlive the view: leaving the Changes tool unmounts it, and
  // coming back to the same conflict hands back the picks, the conflict the
  // navigator was on and the panes' offset (merge-picks-memory.ts).
  const progressKey = mergeProgressKey(git.cwd, path);
  // The panes' offset to restore on this load, instead of landing on the
  // first conflict; null = a fresh start.
  const restoreScroll = useRef<number | null>(null);
  const paneScrollTop = useRef(0);

  useEffect(() => {
    let live = true;
    setState({ phase: 'loading' });
    setResolutions(new Map());
    setCurrent(0);
    setSaveError(null);
    restoreScroll.current = null;
    paneScrollTop.current = 0;
    void loadConflict(path).then((r) => {
      if (!live) return;
      if (r.conflict) {
        const saved = recallMergeProgress(progressKey, r.conflict);
        if (saved) {
          setResolutions(saved.resolutions);
          setCurrent(saved.current);
          restoreScroll.current = saved.scrollTop;
          paneScrollTop.current = saved.scrollTop;
        }
        setState({ phase: 'ready', conflict: r.conflict });
      } else if (r.binary) setState({ phase: 'binary' });
      else setState({ phase: 'error', message: r.error ?? 'Could not load the conflict' });
    });
    return () => {
      live = false;
    };
    // progressKey follows path; a repo change closes the view (the provider
    // drops the open diff with the old root).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, loadConflict]);

  const conflictFile = state.phase === 'ready' ? state.conflict : null;

  const remember = useCallback(
    (next: { resolutions: ReadonlyMap<number, MergeResolution>; current: number }): void => {
      if (!conflictFile) return;
      rememberMergeProgress(progressKey, conflictFile, {
        ...next,
        scrollTop: paneScrollTop.current,
      });
    },
    [conflictFile, progressKey],
  );
  useEffect(() => {
    remember({ resolutions, current });
  }, [remember, resolutions, current]);
  const merge = useMemo(() => {
    if (!conflictFile) return null;
    const ours = splitDoc(conflictFile.ours ?? '');
    const theirs = splitDoc(conflictFile.theirs ?? '');
    const base = splitDoc(conflictFile.base ?? '');
    const chunks = computeMerge(base.lines, ours.lines, theirs.lines);
    const conflictChunkIndexes = chunks.flatMap((c, i) => (c.kind === 'conflict' ? [i] : []));
    return { ours, theirs, chunks, conflictChunkIndexes };
  }, [conflictFile]);

  // Monaco syntax colors, one whole-document colorize per side, async - rows
  // render plain until they resolve. The output reuses the side tokens by
  // source line (OutputRow.side/line), so picking lines never re-tokenizes.
  const [sideTokens, setSideTokens] = useState<{
    a: HlToken[][] | null;
    b: HlToken[][] | null;
  } | null>(null);
  useEffect(() => {
    setSideTokens(null);
    if (!merge) return;
    let cancelled = false;
    // Deferred until the Monaco stack is up (the editor layer warms it at
    // idle) - otherwise a conflict opened during startup stays plain forever.
    const unsubscribe = onMonacoLoaded(() => {
      void (async () => {
        const languageId = await diffLanguageForPath(path);
        if (!languageId || cancelled) return;
        const [a, b] = await Promise.all([
          highlightLines(merge.ours.lines, languageId),
          highlightLines(merge.theirs.lines, languageId),
        ]);
        if (!cancelled) setSideTokens({ a, b });
      })();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [path, merge]);

  const outputRows = useMemo(
    () =>
      merge ? buildOutput(merge.chunks, merge.ours.lines, merge.theirs.lines, resolutions) : [],
    [merge, resolutions],
  );
  const outputLineCount = useMemo(
    () => outputRows.filter((row) => row.kind === 'line').length,
    [outputRows],
  );

  const totalConflicts = merge?.conflictChunkIndexes.length ?? 0;
  const resolvedCount = merge
    ? merge.conflictChunkIndexes.filter((i) => isResolved(resolutions.get(i))).length
    : 0;
  const allResolved = merge != null && resolvedCount === totalConflicts;

  // --- selection ------------------------------------------------------------

  const toggleSide = useCallback(
    (chunkIndex: number, chunk: MergeChunk, side: MergeSide, on: boolean): void => {
      setResolutions((prev) => {
        const next = new Map(prev);
        next.set(chunkIndex, withSide(prev.get(chunkIndex) ?? EMPTY_RESOLUTION, chunk, side, on));
        return next;
      });
    },
    [],
  );

  const togglePick = useCallback((chunkIndex: number, side: MergeSide, line: number): void => {
    setResolutions((prev) => {
      const next = new Map(prev);
      next.set(chunkIndex, withPick(prev.get(chunkIndex) ?? EMPTY_RESOLUTION, side, line));
      return next;
    });
  }, []);

  function setAllSide(side: MergeSide, on: boolean): void {
    if (!merge) return;
    const { chunks } = merge;
    setResolutions((prev) => {
      const next = new Map(prev);
      chunks.forEach((chunk, chunkIndex) => {
        if (chunk.kind !== 'conflict') return;
        next.set(chunkIndex, withSide(prev.get(chunkIndex) ?? EMPTY_RESOLUTION, chunk, side, on));
      });
      return next;
    });
  }

  const allTaken = (side: MergeSide): boolean =>
    merge != null &&
    totalConflicts > 0 &&
    merge.conflictChunkIndexes.every((i) => sideTaken(resolutions.get(i), merge.chunks[i], side));

  // --- scrolling --------------------------------------------------------------
  // The two panes are separate scroll containers (each scrolls horizontally on
  // its own) kept vertically in lock-step; rows are fixed-height so equal
  // scrollTops mean aligned rows.

  const aScrollRef = useRef<HTMLDivElement | null>(null);
  const bScrollRef = useRef<HTMLDivElement | null>(null);
  const conflictEls = useRef(new Map<number, HTMLDivElement>());

  const syncPane =
    (other: React.RefObject<HTMLDivElement | null>) =>
    (e: React.UIEvent<HTMLDivElement>): void => {
      paneScrollTop.current = e.currentTarget.scrollTop;
      remember({ resolutions, current });
      const el = other.current;
      if (el && el.scrollTop !== e.currentTarget.scrollTop) {
        el.scrollTop = e.currentTarget.scrollTop;
      }
    };

  const registerConflictRef = useCallback((ordinal: number, el: HTMLDivElement | null): void => {
    if (el) conflictEls.current.set(ordinal, el);
    else conflictEls.current.delete(ordinal);
  }, []);

  const scrollToConflict = useCallback((ordinal: number, behavior: ScrollBehavior = 'smooth') => {
    setCurrent(ordinal);
    const el = conflictEls.current.get(ordinal);
    const scroller = aScrollRef.current;
    if (!el || !scroller) return;
    scroller.scrollTo({
      top: Math.max(0, el.offsetTop - scroller.clientHeight * 0.3),
      behavior,
    });
  }, []);

  // Land on the first conflict once per file load.
  const didInitialScroll = useRef(false);
  useEffect(() => {
    didInitialScroll.current = false;
  }, [path]);
  useEffect(() => {
    if (!merge || totalConflicts === 0 || didInitialScroll.current) return;
    didInitialScroll.current = true;
    const restore = restoreScroll.current;
    restoreScroll.current = null;
    if (restore == null) {
      requestAnimationFrame(() => scrollToConflict(0, 'auto'));
      return;
    }
    // Back to a file left mid-way: the panes where they were.
    requestAnimationFrame(() => {
      for (const el of [aScrollRef.current, bScrollRef.current]) if (el) el.scrollTop = restore;
    });
  }, [merge, totalConflicts, scrollToConflict]);

  // --- save -------------------------------------------------------------------

  async function save(): Promise<void> {
    if (!merge || !conflictFile || !allResolved) return;
    const lines: string[] = [];
    for (const row of outputRows) {
      if (row.kind !== 'line') return;
      lines.push(row.text);
    }
    // EOL style and final newline follow the side that still has the file.
    const eolDoc = conflictFile.ours != null ? merge.ours : merge.theirs;
    const r = await git.resolveConflict(path, joinDoc(lines, eolDoc));
    if (r.ok) {
      forgetMergeProgress(progressKey);
      onClose();
    } else setSaveError(r.error);
  }

  // Call off the whole operation (git <op> --abort): every file returns to its
  // pre-merge state. The status refresh then drops the conflict entries and
  // changes-view closes this view.
  const opLabel = conflictFile?.op ?? 'merge';
  async function abortMerge(): Promise<void> {
    const ok = await confirmDialog({
      title: `Abort the ${opLabel}?`,
      description:
        `Every file returns to its state before the ${opLabel} started. ` +
        'Selections made here are discarded.',
      confirmLabel: `Abort ${opLabel}`,
      destructive: true,
    });
    if (!ok) return;
    const r = await git.abortMerge();
    if (r.ok) forgetMergeProgress(progressKey);
    else if (r.error) setSaveError(r.error);
  }

  const { icon: FileIcon, iconClass } = fileGlyph('!');
  const busy = git.busy != null;
  const oursLabel = conflictFile
    ? `${status?.branch ?? 'HEAD'}${conflictFile.oursSha ? ` · ${conflictFile.oursSha}` : ''}`
    : '';
  const theirsLabel = conflictFile
    ? `${conflictFile.theirsName ?? 'incoming'}${conflictFile.theirsSha ? ` · ${conflictFile.theirsSha}` : ''}`
    : '';

  return (
    <div className="flex min-w-0 flex-1 flex-col bg-background">
      {/* Toolbar */}
      <div className="flex h-[38px] shrink-0 items-center gap-2 border-b border-border px-3">
        <button
          type="button"
          aria-label="Back to graph"
          title="Back to graph"
          onClick={onClose}
          className="flex size-6 shrink-0 items-center justify-center rounded-sm text-foreground-muted transition-colors hover:bg-muted hover:text-foreground"
        >
          <ArrowLeft className="size-[13px]" />
        </button>
        <FileIcon className={cn('size-[13px] shrink-0', iconClass)} />
        <span className="min-w-0 truncate font-mono text-xs font-medium text-foreground">
          {path}
        </span>
        <span
          className={cn(
            'shrink-0 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-bold',
            letterClass('!'),
          )}
        >
          !
        </span>
        <div className="min-w-0 flex-1" />
        {saveError && (
          <span className="min-w-0 truncate font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-destructive">
            {saveError}
          </span>
        )}
        {merge && (
          <span className="shrink-0 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-medium text-foreground-muted">
            {totalConflicts === 0 ? 'auto-merged' : `${resolvedCount} / ${totalConflicts} resolved`}
          </span>
        )}
        {resolutions.size > 0 && (
          <button
            type="button"
            onClick={() => setResolutions(new Map())}
            className="flex shrink-0 items-center gap-1 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-foreground-muted transition-colors hover:text-foreground"
          >
            <RotateCcw className="size-[11px]" />
            Reset
          </button>
        )}
        {state.phase !== 'loading' && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void abortMerge()}
            className="flex shrink-0 items-center gap-1 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-destructive transition-opacity hover:opacity-80 disabled:opacity-40"
          >
            <Ban className="size-[11px]" />
            Abort {opLabel}
          </button>
        )}
        <button
          type="button"
          disabled={!allResolved || busy}
          onClick={() => void save()}
          className="flex shrink-0 items-center gap-1 rounded-md bg-primary px-2.5 py-[3px] font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
        >
          <Check className="size-[11px]" strokeWidth={3} />
          Save & stage
        </button>
        <button
          type="button"
          aria-label="Close merge view"
          title="Close merge view"
          onClick={onClose}
          className="flex size-6 shrink-0 items-center justify-center rounded-sm text-foreground-muted transition-colors hover:bg-muted hover:text-foreground"
        >
          <X className="size-[13px]" />
        </button>
      </div>

      {/* Body */}
      {state.phase === 'loading' ? (
        <Notice>Loading conflict…</Notice>
      ) : state.phase === 'binary' ? (
        <Notice>Binary file - resolve it in a terminal (git checkout --ours / --theirs).</Notice>
      ) : state.phase === 'error' ? (
        <Notice>{state.message}</Notice>
      ) : (
        <Group
          orientation="vertical"
          defaultLayout={mergeLayout.defaultLayout}
          onLayoutChanged={mergeLayout.onLayoutChanged}
          className="min-h-0 flex-1"
        >
          {/* A | B panes */}
          <Panel id="panes" defaultSize="62%" minSize="25%" className="flex min-w-0 flex-col">
            <div className="flex shrink-0 items-stretch border-b border-border bg-surface">
              <PaneHeader
                side="a"
                label={oursLabel}
                checked={allTaken('a')}
                onCheckedChange={(on) => setAllSide('a', on)}
              />
              <div className="w-px shrink-0 bg-border" />
              <PaneHeader
                side="b"
                label={theirsLabel}
                op={conflictFile?.op ?? undefined}
                checked={allTaken('b')}
                onCheckedChange={(on) => setAllSide('b', on)}
              />
            </div>
            <div className="flex min-h-0 flex-1">
              <div
                ref={aScrollRef}
                onScroll={syncPane(bScrollRef)}
                className="relative min-w-0 flex-1 overflow-auto"
                style={fontStyle}
              >
                {/* Rows sit on a canvas as wide as the widest line so their
                    side wash spans the whole scroll width (diff-layout.ts).
                    The canvas is unpositioned: conflict rows keep the pane as
                    offsetParent for scrollToConflict. */}
                <div className={DIFF_CANVAS}>
                  {merge?.chunks.map((chunk, chunkIndex) => (
                    <PaneChunk
                      key={chunkIndex}
                      chunk={chunk}
                      chunkIndex={chunkIndex}
                      side="a"
                      lines={merge.ours.lines}
                      tokens={sideTokens?.a ?? null}
                      res={resolutions.get(chunkIndex)}
                      onToggleSide={toggleSide}
                      onTogglePick={togglePick}
                      registerConflictRef={registerConflictRef}
                    />
                  ))}
                </div>
              </div>
              <div className="w-px shrink-0 self-stretch bg-border" />
              <div
                ref={bScrollRef}
                onScroll={syncPane(aScrollRef)}
                className="relative min-w-0 flex-1 overflow-auto"
                style={fontStyle}
              >
                <div className={DIFF_CANVAS}>
                  {merge?.chunks.map((chunk, chunkIndex) => (
                    <PaneChunk
                      key={chunkIndex}
                      chunk={chunk}
                      chunkIndex={chunkIndex}
                      side="b"
                      lines={merge.theirs.lines}
                      tokens={sideTokens?.b ?? null}
                      res={resolutions.get(chunkIndex)}
                      onToggleSide={toggleSide}
                      onTogglePick={togglePick}
                    />
                  ))}
                </div>
              </div>
            </div>
          </Panel>
          <Separator
            className={
              'h-px shrink-0 bg-border transition-colors ' +
              'data-[separator=hover]:bg-primary/60 data-[separator=active]:bg-primary'
            }
          />
          {/* Output */}
          <Panel id="output" defaultSize="38%" minSize="15%" className="flex min-w-0 flex-col">
            <div className="flex h-7 shrink-0 items-center gap-2 border-b border-border bg-surface px-3">
              <span className="font-mono text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold text-foreground">
                Output
              </span>
              <div className="min-w-0 flex-1" />
              {totalConflicts > 0 && (
                <>
                  <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-primary">
                    conflict {Math.min(current + 1, totalConflicts)} of {totalConflicts}
                  </span>
                  <button
                    type="button"
                    aria-label="Previous conflict"
                    title="Previous conflict"
                    onClick={() =>
                      scrollToConflict((current - 1 + totalConflicts) % totalConflicts)
                    }
                    className="flex size-5 shrink-0 items-center justify-center rounded-sm border border-border text-foreground-muted transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <ChevronUp className="size-[11px]" />
                  </button>
                  <button
                    type="button"
                    aria-label="Next conflict"
                    title="Next conflict"
                    onClick={() => scrollToConflict((current + 1) % totalConflicts)}
                    className="flex size-5 shrink-0 items-center justify-center rounded-sm border border-border text-foreground-muted transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <ChevronDown className="size-[11px]" />
                  </button>
                </>
              )}
              <div className="min-w-0 flex-1" />
              <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-muted">
                {outputLineCount} lines
              </span>
            </div>
            <div className="min-h-0 flex-1 overflow-auto" style={fontStyle}>
              {/* Line numbers count up through the chunks (OutputLine). */}
              <div className={cn(DIFF_CANVAS, '[counter-reset:merge-output]')}>
                {merge?.chunks.map((chunk, chunkIndex) => (
                  <OutputChunk
                    key={chunkIndex}
                    chunk={chunk}
                    chunkIndex={chunkIndex}
                    a={merge.ours.lines}
                    b={merge.theirs.lines}
                    res={resolutions.get(chunkIndex)}
                    tokens={sideTokens}
                    onGapClick={scrollToConflict}
                  />
                ))}
              </div>
            </div>
          </Panel>
        </Group>
      )}
    </div>
  );
}
