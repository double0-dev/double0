import { SessionUsageLine } from '../usage-insights/session-usage-line';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  FileDiff,
  GitPullRequest,
  X,
} from 'lucide-react';
import { TokenText } from './token-text';
import { useGit } from './git-context';
import { useChangesFontStyle } from './font';
import { diffLanguageForPath, highlightHunk, type HlToken } from './diff-highlight';
import { onMonacoLoaded } from '@renderer/lib/monaco/monaco-loaded';
import {
  foldedBefore,
  foldedBetween,
  parseUnifiedDiff,
  type DiffLine,
  type ParsedDiff,
} from '@renderer/lib/git/diff';
import { combinedStatusLetter, type GitFileStatus } from '@renderer/lib/git/types';
import { fileGlyph, letterClass } from '@renderer/lib/git/glyphs';
import { DIFF_CANVAS, DIFF_PINNED, DIFF_SCROLLER } from './diff-layout';
import { cn } from '@renderer/lib/utils';
import { hasKeyModifier, stepFocusItem } from '@renderer/lib/workspace/focus-regions';
import { FilePath } from '@renderer/components/file-path';
import { GutterAddButton, HunkCommentBadge, ReviewBar } from './diff-comments';
import { useDiffComments } from './use-diff-comments';
import { DrawerCommitBar } from './drawer-commit-bar';
import { FailedChecksLine } from '../pipelines/failed-checks-line';
import { ReviewThreadsLine } from './review-threads-line';

/** Per-file ± counts keyed by repo-relative path (null count = binary). */
type Counts = Map<string, { add: number | null; del: number | null }>;

function lineBg(kind: DiffLine['kind']): string {
  if (kind === 'add') return 'bg-success/[0.08]';
  if (kind === 'del') return 'bg-destructive/[0.07]';
  return '';
}

/** One diff line, drawer-compact: a single line-number column (the old number
 * for removals, the new one otherwise) + marker + code. With `onPick`, hovering
 * the row swaps its number for the comment "+". Also a review thread's code
 * in the request panel (request-threads.tsx). */
export function DrawerLine({
  line,
  tokens,
  selected = false,
  onPick,
}: {
  line: DiffLine;
  tokens?: HlToken[];
  selected?: boolean;
  onPick?: (extend: boolean) => void;
}) {
  return (
    <div
      className={cn(
        'group/line relative flex items-stretch py-0.5',
        lineBg(line.kind),
        selected && 'shadow-[inset_2px_0_0_var(--color-primary)]',
      )}
    >
      {onPick && <GutterAddButton onPick={onPick} className="left-1.5" />}
      <span
        className={cn(
          'w-8 shrink-0 pr-1 text-right font-mono',
          onPick && 'group-hover/line:invisible',
          line.kind === 'add'
            ? 'text-success'
            : line.kind === 'del'
              ? 'text-destructive'
              : 'text-foreground-subtle',
        )}
      >
        {line.kind === 'del' ? (line.oldNo ?? '') : (line.newNo ?? '')}
      </span>
      <span
        className={cn(
          'w-4 shrink-0 text-center font-mono font-semibold',
          line.kind === 'add' ? 'text-success' : 'text-destructive',
        )}
      >
        {line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ''}
      </span>
      <span
        className={cn(
          'whitespace-pre pr-3 font-mono',
          line.kind === 'add' ? 'text-foreground' : 'text-foreground-muted',
        )}
      >
        <TokenText text={line.text} tokens={tokens} />
      </span>
    </div>
  );
}

function Fold({ children }: { children: string }) {
  return (
    <div className={cn('flex justify-center py-1', DIFF_PINNED)}>
      <span className="font-mono text-[length:calc(1em_-_1px)] text-foreground-subtle">
        {children}
      </span>
    </div>
  );
}

/**
 * One expanded file's diff: loaded on mount (worktree vs HEAD, so staged and
 * unstaged edits show as one change), re-loaded when the repo changes underneath
 * (`status` is the drawer's freshness signal). Read-only - staging lives in the
 * Changes tool window.
 */
function DrawerFileDiff({ file }: { file: GitFileStatus }) {
  const git = useGit();
  const [state, setState] = useState<{
    raw: string | null;
    parsed: ParsedDiff | null;
    binary: boolean;
    error: string | null;
  }>({ raw: null, parsed: null, binary: false, error: null });
  const fontStyle = useChangesFontStyle();

  // Keyed on the status snapshot (not the whole context value, which changes
  // identity on every provider state flip) so the diff re-reads exactly when
  // the repo changed underneath.
  const { loadDiff, status } = git;
  const { path, untracked } = file;
  useEffect(() => {
    let cancelled = false;
    void loadDiff(path, untracked ? { untracked: true } : { head: true }).then((r) => {
      if (cancelled) return;
      const raw = r.diff ?? '';
      const binary = r.binary ?? false;
      const error = r.error ?? null;
      // Every repo tick re-reads the diff, and most find it unchanged (the
      // agent edited another file). Keep the parsed diff then: a fresh parse
      // resets the syntax colors below, so the rows blinked plain each tick.
      setState((prev) =>
        prev.parsed && prev.raw === raw && prev.binary === binary && prev.error === error
          ? prev
          : { raw, parsed: parseUnifiedDiff(raw), binary, error },
      );
    });
    return () => {
      cancelled = true;
    };
  }, [loadDiff, path, untracked, status]);

  // Monaco syntax colors, async - rows render plain until the map resolves.
  const parsed = state.parsed;
  const [tokensByLine, setTokensByLine] = useState<Map<DiffLine, HlToken[]> | null>(null);
  useEffect(() => {
    setTokensByLine(null);
    if (!parsed) return;
    let cancelled = false;
    // Deferred until the Monaco stack is up (the editor layer warms it at
    // idle) - otherwise a drawer opened during startup stays plain forever.
    const unsubscribe = onMonacoLoaded(() => {
      void (async () => {
        const languageId = await diffLanguageForPath(path);
        if (!languageId || cancelled) return;
        const map = new Map<DiffLine, HlToken[]>();
        for (const hunk of parsed.hunks) {
          for (const [line, tokens] of await highlightHunk(hunk, languageId)) map.set(line, tokens);
          if (cancelled) return;
        }
        if (!cancelled) setTokensByLine(map);
      })();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [path, parsed]);

  const [collapsedHunks, setCollapsedHunks] = useState<number[]>([]);
  const toggleHunk = (i: number): void =>
    setCollapsedHunks((prev) => (prev.includes(i) ? prev.filter((x) => x !== i) : [...prev, i]));

  // Worktree vs HEAD - the drawer's one comparison (untracked files too).
  const comments = useDiffComments({ path, base: 'head', parsed, inset: 'px-2' });

  // ONE flat, keyed row list - not hunk > line > comment nesting - so the open
  // composer (always keyed `composer`) is moved, never re-created, when the
  // agent's edits shift its lines or renumber its hunk: the text field keeps
  // its caret, focus and any half-typed character.
  const rows = (diff: ParsedDiff): ReactNode[] => {
    const out: ReactNode[] = [];
    const before = foldedBefore(diff.hunks[0]);
    if (before > 0) out.push(<Fold key="fold:start">{`··· ${before} unchanged lines ···`}</Fold>);
    diff.hunks.forEach((hunk, i) => {
      const collapsed = collapsedHunks.includes(i);
      const between = i > 0 ? foldedBetween(diff.hunks[i - 1], hunk) : 0;
      const Chevron = collapsed ? ChevronRight : ChevronDown;
      if (between > 0) {
        out.push(<Fold key={`fold:${i}`}>{`··· ${between} unchanged lines ···`}</Fold>);
      }
      out.push(
        <div
          key={`hunk:${i}`}
          className={cn(
            'flex items-center gap-2 border-y border-border bg-muted px-3 py-[4px] first:border-t-0',
            DIFF_PINNED,
          )}
        >
          <button
            type="button"
            aria-label={collapsed ? 'Expand hunk' : 'Collapse hunk'}
            onClick={() => toggleHunk(i)}
            className="shrink-0 text-foreground-muted hover:text-foreground"
          >
            <Chevron className="size-[11px]" />
          </button>
          <span className="shrink-0 font-mono font-medium text-[#60a5fa]">{hunk.header}</span>
          {hunk.context && (
            <span className="min-w-0 truncate font-mono text-foreground-muted">{hunk.context}</span>
          )}
          {collapsed && comments && (
            <>
              <div className="min-w-0 flex-1" />
              <HunkCommentBadge count={comments.hunkCount(i)} />
            </>
          )}
        </div>,
      );
      if (collapsed) return;
      hunk.lines.forEach((line, j) => {
        out.push(
          <DrawerLine
            key={`line:${i}:${j}`}
            line={line}
            tokens={tokensByLine?.get(line)}
            selected={comments?.isSelected(i, j)}
            onPick={comments ? (extend) => comments.pick(i, j, extend) : undefined}
          />,
        );
        if (comments) out.push(...comments.after(i, j));
      });
    });
    if (comments) out.push(...comments.outdated);
    return out;
  };

  return (
    <div
      className={cn('overflow-x-auto border-y border-border bg-background', DIFF_SCROLLER)}
      style={fontStyle}
    >
      {state.error ? (
        <Fold>{state.error}</Fold>
      ) : state.binary ? (
        <Fold>Binary file - no text diff.</Fold>
      ) : parsed == null ? (
        <Fold>Loading diff…</Fold>
      ) : parsed.hunks.length === 0 ? (
        <Fold>No changes in this file.</Fold>
      ) : (
        // Rows scroll sideways on a canvas as wide as the widest line, hunk
        // headers stay pinned to the viewport (see diff-layout.ts).
        <div className={DIFF_CANVAS}>{rows(parsed)}</div>
      )}
    </div>
  );
}

/**
 * The session-changes drawer: a compact, read-only overview of everything the
 * session changed (its uncommitted work vs HEAD) - a file accordion where each
 * expanded row shows that file's diff in place. Toggled from the pane
 * tab-strip's file-diff button. Its commit box commits every listed change
 * ("Stage & commit", "Stage, commit & push" - drawer-commit-bar.tsx); staging single
 * files and hunks stays in the Changes tool window ("Open in Changes" below).
 */
export function SessionChangesDrawer({
  sessionId,
  onClose,
  onOpenTool: onOpenChanges,
}: {
  sessionId?: string | null;
  onClose: () => void;
  /** Open the full Changes tool window on this session (the footer link). */
  onOpenTool?: () => void;
}) {
  const git = useGit();
  const files = git.status?.repo ? git.status.files : [];
  const [expanded, setExpanded] = useState<string | null>(null);

  // Per-file ± counts, re-read whenever the status snapshot changes (the
  // provider already debounces the underlying git watcher).
  const [counts, setCounts] = useState<Counts>(new Map());
  const { loadNumstat, status } = git;
  useEffect(() => {
    if (!status?.repo) {
      setCounts(new Map());
      return;
    }
    let cancelled = false;
    void loadNumstat().then((r) => {
      if (cancelled || !r.entries) return;
      setCounts(new Map(r.entries.map((e) => [e.path, { add: e.add, del: e.del }])));
    });
    return () => {
      cancelled = true;
    };
  }, [loadNumstat, status]);

  const totalAdd = [...counts.values()].reduce((sum, c) => sum + (c.add ?? 0), 0);
  const totalDel = [...counts.values()].reduce((sum, c) => sum + (c.del ?? 0), 0);

  // Keyboard: the drawer is a focus region (⇧⌘→ past the last tab lands here,
  // ⇧⌘← goes back; see lib/workspace/focus-regions.ts). ↑/↓ walk the file
  // rows, → expands the focused file's diff, ← collapses it; Enter/Space are
  // the row's own click (toggle), so the diff opens exactly as with the mouse.
  const onListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    // Bare arrows only: ⇧⌘Arrow is the section walk.
    if (hasKeyModifier(e)) return;
    const target = e.target as HTMLElement;
    const item = target.closest<HTMLElement>('[data-focus-item]');
    const step = (delta: 1 | -1): void => {
      const next = stepFocusItem(e.currentTarget, target, delta);
      if (!next) return;
      e.preventDefault();
      next.focus();
    };
    switch (e.key) {
      case 'ArrowDown':
        step(1);
        return;
      case 'ArrowUp':
        step(-1);
        return;
      case 'ArrowRight':
      case 'ArrowLeft': {
        const path = item?.dataset.focusKey;
        if (!path) return;
        e.preventDefault();
        if (e.key === 'ArrowRight') setExpanded(path);
        else if (expanded === path) setExpanded(null);
      }
    }
  };
  // Where focus lands when the region is entered: the expanded file, else the
  // first row (`focusRegion` falls back to the first item on its own).
  const currentPath = expanded;

  return (
    <div
      data-focus-region="drawer"
      className="group/region flex h-full min-h-0 flex-col overflow-hidden bg-surface text-[length:calc(11px*var(--ui-font-scale,1))] focus-frame"
    >
      {/* Header - the title tints primary while the drawer holds keyboard focus. */}
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <FileDiff className="size-[13px] shrink-0 text-foreground region-kbd-focus:text-primary" />
        <span className="shrink-0 text-xs font-semibold text-foreground region-kbd-focus:text-primary">
          Session changes
        </span>
        {files.length > 0 && (
          <span className="shrink-0 rounded-full bg-muted px-1.5 py-px font-mono text-[length:calc(9px*var(--ui-font-scale,1))] font-semibold text-foreground-muted">
            {files.length}
          </span>
        )}
        <div className="min-w-0 flex-1" />
        {totalAdd > 0 && (
          <span className="shrink-0 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-success">
            +{totalAdd}
          </span>
        )}
        {totalDel > 0 && (
          <span className="shrink-0 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-destructive">
            −{totalDel}
          </span>
        )}
        <button
          type="button"
          aria-label="Close session changes"
          onClick={onClose}
          className="flex size-5 shrink-0 items-center justify-center rounded-sm text-foreground-muted transition-colors hover:bg-muted hover:text-foreground"
        >
          <X className="size-3" />
        </button>
      </div>

      {/* File accordion */}
      <div onKeyDown={onListKeyDown} className="min-h-0 flex-1 overflow-y-auto py-1">
        {git.status == null ? (
          <p className="px-3 py-2 text-foreground-muted">Loading changes…</p>
        ) : !git.status.repo ? (
          <p className="px-3 py-2 text-foreground-muted">This session isn’t in a git repository.</p>
        ) : files.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-6 py-8 text-center">
            <Check className="size-4 text-success" />
            <p className="text-foreground-muted">No uncommitted changes in this session.</p>
          </div>
        ) : (
          files.map((file) => {
            const letter = combinedStatusLetter(file);
            const { icon: FileIcon, iconClass } = fileGlyph(letter);
            const count = counts.get(file.path);
            const isExpanded = expanded === file.path;
            const Chevron = isExpanded ? ChevronDown : ChevronRight;
            return (
              <Fragment key={file.path}>
                <button
                  type="button"
                  title={file.path}
                  aria-expanded={isExpanded}
                  data-focus-item
                  data-focus-key={file.path}
                  data-focus-current={file.path === currentPath || undefined}
                  onClick={() => setExpanded(isExpanded ? null : file.path)}
                  className={cn(
                    'flex w-full items-center gap-1.5 px-3 py-[5px] text-left outline-none transition-colors kbd-focus:ring-1 kbd-focus:ring-inset kbd-focus:ring-primary',
                    isExpanded ? 'bg-accent' : 'hover:bg-muted/60',
                  )}
                >
                  <Chevron className="size-[11px] shrink-0 text-foreground-subtle" />
                  <FileIcon className={cn('size-3 shrink-0', iconClass)} />
                  <FilePath
                    path={file.path}
                    muted={letter === 'D'}
                    className="min-w-0 flex-1 font-mono"
                  />
                  {count != null && count.add != null && count.add > 0 && (
                    <span className="shrink-0 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-success">
                      +{count.add}
                    </span>
                  )}
                  {count != null && count.del != null && count.del > 0 && (
                    <span className="shrink-0 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-destructive">
                      −{count.del}
                    </span>
                  )}
                  <span
                    className={cn(
                      'shrink-0 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-bold',
                      letterClass(letter),
                    )}
                  >
                    {letter}
                  </span>
                </button>
                {isExpanded && <DrawerFileDiff file={file} />}
              </Fragment>
            );
          })
        )}
      </div>

      {/* The session's review - comments waiting to go to its agent. */}
      <ReviewBar />

      {/* The session branch's open request has unresolved review threads: to its panel. */}
      {onOpenChanges && git.status?.repo && !git.status.detached && git.status.branch && (
        <ReviewThreadsLine
          refName={git.status.branch}
          onOpen={onOpenChanges}
          className="shrink-0 border-t border-border px-3 py-2"
        />
      )}

      {/* The session branch's newest pipeline failed: its jobs to the agent. */}
      {git.status?.repo && !git.status.detached && git.status.branch && (
        <FailedChecksLine
          refName={git.status.branch}
          className="shrink-0 border-t border-border px-3 py-2"
        />
      )}

      {/* Commit everything listed, optionally pushing. */}
      {git.status?.repo && <DrawerCommitBar files={files} />}

      {/* What the session cost and produced. */}
      {sessionId && <SessionUsageLine sessionId={sessionId} />}

      {/* Footer: hand off to the full Changes tool window (staging, history). */}
      {onOpenChanges && (
        <button
          type="button"
          onClick={onOpenChanges}
          className="flex shrink-0 items-center gap-1.5 border-t border-border px-3 py-2 text-left text-foreground-muted transition-colors hover:bg-muted hover:text-foreground"
        >
          <GitPullRequest className="size-3 shrink-0" />
          <span className="font-medium">Open in Changes</span>
          <div className="min-w-0 flex-1" />
          <ArrowUpRight className="size-[11px] shrink-0 text-foreground-subtle" />
        </button>
      )}
    </div>
  );
}
