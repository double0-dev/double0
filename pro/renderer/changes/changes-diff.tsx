import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ArrowLeft, ChevronDown, ChevronRight, Plus, Undo2, X } from 'lucide-react';
import { confirmDialog } from '@renderer/components/ui/confirm-dialog';
import { ChangesImageDiff } from './changes-image-diff';
import { TokenText } from './token-text';
import { useGit } from './git-context';
import { useChangesFontStyle } from './font';
import {
  cachedDiffLanguage,
  diffLanguageForPath,
  highlightHunk,
  peekHunk,
  type HlToken,
} from './diff-highlight';
import { isMonacoLoaded, onMonacoLoaded } from '@renderer/lib/monaco/monaco-loaded';
import {
  foldedBefore,
  foldedBetween,
  splitRows,
  type DiffHunk,
  type DiffLine,
  type ParsedDiff,
} from '@renderer/lib/git/diff';
import { fileGlyph, letterClass } from '@renderer/lib/git/glyphs';
import { DIFF_CANVAS, DIFF_PINNED, DIFF_SCROLLER } from './diff-layout';
import type { ReviewBase } from './anchor';
import { cn } from '@renderer/lib/utils';
import { GutterAddButton, HunkCommentBadge, ReviewBar } from './diff-comments';
import { useDiffComments } from './use-diff-comments';
import { changesKey, useRememberedScroll, useRememberedState } from './remembered';

export type DiffStyle = 'inline' | 'split';

const NO_HUNKS: number[] = [];

// Longest a freshly opened diff stays hidden waiting for its syntax colors
// before it shows plain (colorizing a typical file takes a few ms).
const REVEAL_TIMEOUT_MS = 250;

/** One side of an image comparison: a working-tree file (read from disk) or a
 * git blob (`git show <spec>`). */
export type ImageSide = { kind: 'worktree'; path: string } | { kind: 'git'; spec: string };

/** How to preview a changed image instead of a text diff. A null side means
 * that version doesn't exist - `before` null = added, `after` null = deleted. */
export type ImageDiffSpec = {
  before: ImageSide | null;
  after: ImageSide | null;
};

/** What the viewer needs to render any diff - working-tree or one commit's. */
export type DiffViewTarget = {
  path: string;
  /** Status letter shown in the toolbar (M/A/D/R/!…). */
  letter: string;
  /** Hunk stage/unstage/discard available (tracked, non-conflicted worktree diffs only). */
  canApply: boolean;
  /** Staged-side worktree diff - flips the hunk action to "Unstage hunk". */
  staged: boolean;
  /** Set when the file is an image: preview the picture(s) instead of a text diff. */
  image?: ImageDiffSpec;
  /** The comparison diff comments anchor to; absent = no comments (merge view). */
  reviewBase?: ReviewBase;
};

/** The comment-row hooks a line takes when the diff offers comments. */
type LinePick = { selected?: boolean; onPick?: (extend: boolean) => void };

function Fold({ children }: { children: string }) {
  return (
    <div className={cn('flex justify-center py-1.5', DIFF_PINNED)}>
      <span className="font-mono text-[length:calc(1em_-_1px)] text-foreground-subtle">
        {children}
      </span>
    </div>
  );
}

function lineBg(kind: DiffLine['kind']): string {
  if (kind === 'add') return 'bg-success/[0.08]';
  if (kind === 'del') return 'bg-destructive/[0.07]';
  return '';
}

function InlineLine({
  line,
  tokens,
  selected = false,
  onPick,
}: { line: DiffLine; tokens?: HlToken[] } & LinePick) {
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
          'w-11 shrink-0 pr-1 text-right font-mono',
          line.kind === 'del' ? 'text-destructive' : 'text-foreground-subtle',
          onPick && 'group-hover/line:invisible',
        )}
      >
        {line.oldNo ?? ''}
      </span>
      <span
        className={cn(
          'w-9 shrink-0 pr-1 text-right font-mono',
          line.kind === 'add' ? 'text-success' : 'text-foreground-subtle',
        )}
      >
        {line.newNo ?? ''}
      </span>
      <span
        className={cn(
          'w-[22px] shrink-0 text-center font-mono font-semibold',
          line.kind === 'add' ? 'text-success' : 'text-destructive',
        )}
      >
        {line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ''}
      </span>
      <span
        className={cn(
          'whitespace-pre pr-4 font-mono',
          line.kind === 'add' ? 'text-foreground' : 'text-foreground-muted',
        )}
      >
        <TokenText text={line.text} tokens={tokens} />
      </span>
    </div>
  );
}

function SplitCell({
  line,
  tokens,
  selected = false,
  onPick,
}: { line: DiffLine | null; tokens?: HlToken[] } & LinePick) {
  if (line === null) {
    return <div className="h-[calc(1em_+_8px)] w-full bg-muted/45" />;
  }
  return (
    <div
      className={cn(
        'group/line relative flex h-[calc(1em_+_8px)] w-full items-center',
        lineBg(line.kind),
        selected && 'shadow-[inset_2px_0_0_var(--color-primary)]',
      )}
    >
      {onPick && <GutterAddButton onPick={onPick} className="left-0.5" />}
      <span
        className={cn(
          'w-8 shrink-0 pr-1 text-right font-mono text-[length:calc(1em_-_1px)]',
          onPick && 'group-hover/line:invisible',
          line.kind === 'add'
            ? 'text-success'
            : line.kind === 'del'
              ? 'text-destructive'
              : 'text-foreground-subtle',
        )}
      >
        {line.kind === 'add' ? line.newNo : line.oldNo}
      </span>
      <span
        className={cn(
          'w-4 shrink-0 text-center font-mono text-[length:calc(1em_-_1px)] font-semibold',
          line.kind === 'add' ? 'text-success' : 'text-destructive',
        )}
      >
        {line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ''}
      </span>
      <span
        className={cn(
          'truncate whitespace-pre pr-2 font-mono text-[length:calc(1em_-_1px)]',
          line.kind === 'add' ? 'text-foreground' : 'text-foreground-muted',
        )}
      >
        <TokenText text={line.text} tokens={tokens} />
      </span>
    </div>
  );
}

function HunkHeader({
  hunk,
  collapsed,
  comments = 0,
  onToggle,
  canApply,
  staged,
  busy,
  onDiscard,
  onApply,
}: {
  hunk: DiffHunk;
  collapsed: boolean;
  /** Comments on the hunk's lines - badged while it is collapsed. */
  comments?: number;
  onToggle: () => void;
  /** Hunk-level apply is impossible for untracked files (no tracked base). */
  canApply: boolean;
  staged: boolean;
  busy: boolean;
  onDiscard: () => void;
  onApply: () => void;
}) {
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  return (
    <div
      className={cn(
        'flex items-center gap-2 border-y border-border bg-muted px-3 py-[5px] first:border-t-0',
        DIFF_PINNED,
      )}
    >
      <button
        type="button"
        aria-label={collapsed ? 'Expand hunk' : 'Collapse hunk'}
        onClick={onToggle}
        className="shrink-0 text-foreground-muted hover:text-foreground"
      >
        <Chevron className="size-[11px]" />
      </button>
      <span className="shrink-0 font-mono font-medium text-[#60a5fa]">{hunk.header}</span>
      {hunk.context && (
        <span className="min-w-0 truncate font-mono text-foreground-muted">{hunk.context}</span>
      )}
      <div className="min-w-0 flex-1" />
      {collapsed && <HunkCommentBadge count={comments} />}
      {canApply && (
        <>
          {!staged && (
            <button
              type="button"
              disabled={busy}
              onClick={onDiscard}
              className="flex shrink-0 items-center gap-1 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-destructive transition-opacity hover:opacity-80 disabled:opacity-40"
            >
              <Undo2 className="size-[11px]" />
              Discard hunk
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={onApply}
            className={cn(
              'flex shrink-0 items-center gap-1 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold transition-opacity hover:opacity-80 disabled:opacity-40',
              staged ? 'text-foreground-muted' : 'text-primary',
            )}
          >
            {staged ? <Undo2 className="size-[11px]" /> : <Plus className="size-[11px]" />}
            {staged ? 'Unstage hunk' : 'Stage hunk'}
          </button>
        </>
      )}
    </div>
  );
}

/**
 * The Changes view's file diff: toolbar (file, ±counts, inline/split toggle),
 * then hunks with per-hunk stage/unstage/discard. Data (the parsed diff) is
 * owned by changes-view.tsx, which reloads it as the repo changes.
 */
export function ChangesDiff({
  target,
  parsed,
  binary,
  loadError,
  style,
  onStyleChange,
  onClose,
}: {
  target: DiffViewTarget;
  parsed: ParsedDiff | null;
  binary: boolean;
  loadError: string | null;
  style: DiffStyle;
  onStyleChange: (style: DiffStyle) => void;
  onClose: () => void;
}) {
  const git = useGit();
  const { letter, canApply } = target;

  // Each file's diff opens where it was left - scrolled and with the same
  // hunks folded - after the Changes tool was closed and opened again. The
  // offset is applied once the file's rows are on the page (a loading diff has
  // nothing to scroll), once per file - a refresh never moves the reader.
  const fileKey = changesKey(git.cwd, 'diff', target.reviewBase ?? letter, target.path);
  const [collapsedHunks, setCollapsedHunks] = useRememberedState<number[]>(
    changesKey(fileKey, 'folded'),
    NO_HUNKS,
  );
  const contentReady = loadError != null || binary || !!target.image || parsed != null;
  const scrollRef = useRememberedScroll<HTMLDivElement>(fileKey, contentReady);
  const { icon: FileIcon, iconClass } = fileGlyph(letter);
  const busy = git.busy != null;
  // The Changes font setting applies to the diff body only (the rendered code
  // lines below); the toolbar and everything else stay on the app font.
  const fontStyle = useChangesFontStyle();

  // Syntax highlighting for the diff body, colored by Monaco (the same
  // tokenizer + theme the editor uses, so the two surfaces match exactly).
  // Colorizing is async, so to keep rows from painting plain and then
  // restyling: hunks colorized before come straight from the cache on the
  // first render (`peeked`), and a file with nothing cached keeps its body
  // hidden until its tokens land (capped by REVEAL_TIMEOUT_MS). Unmatched
  // extensions (and images/binaries) simply render as plain text.
  const peeked = useMemo(() => {
    if (target.image || !parsed) return null;
    const languageId = cachedDiffLanguage(target.path);
    if (languageId === undefined) return null;
    const map = new Map<DiffLine, HlToken[]>();
    if (languageId === null) return { map, complete: true };
    let complete = true;
    for (const hunk of parsed.hunks) {
      const hunkTokens = peekHunk(hunk, languageId);
      if (!hunkTokens) complete = false;
      else for (const [line, tokens] of hunkTokens) map.set(line, tokens);
    }
    return { map, complete };
  }, [target.path, target.image, parsed]);
  const [resolved, setResolved] = useState<{
    parsed: ParsedDiff;
    map: Map<DiffLine, HlToken[]>;
  } | null>(null);
  // The path whose body has been shown - later refreshes of it never hide.
  const [revealedPath, setRevealedPath] = useState<string | null>(null);
  const needsColorize = !!parsed && !target.image && !peeked?.complete;
  useEffect(() => {
    if (!needsColorize || !parsed) return;
    let cancelled = false;
    const path = target.path;
    const reveal = setTimeout(() => setRevealedPath(path), REVEAL_TIMEOUT_MS);
    // Deferred until the Monaco stack is up (the editor layer warms it at
    // idle) - otherwise a diff opened during startup stays plain forever.
    const unsubscribe = onMonacoLoaded(() => {
      void (async () => {
        const languageId = await diffLanguageForPath(path);
        if (cancelled) return;
        if (!languageId) {
          setRevealedPath(path);
          return;
        }
        const map = new Map<DiffLine, HlToken[]>();
        for (const hunk of parsed.hunks) {
          for (const [line, tokens] of await highlightHunk(hunk, languageId)) map.set(line, tokens);
          if (cancelled) return;
        }
        setResolved({ parsed, map });
        setRevealedPath(path);
      })();
    });
    return () => {
      cancelled = true;
      clearTimeout(reveal);
      unsubscribe();
    };
  }, [needsColorize, target.path, parsed]);
  const tokensByLine =
    (peeked?.complete ? peeked.map : null) ??
    (resolved?.parsed === parsed ? resolved.map : null) ??
    peeked?.map ??
    null;
  // Hold a freshly opened file's rows back (layout kept) while its colors are
  // on the way - but never wait on a Monaco stack that isn't up yet.
  const holdBody = needsColorize && revealedPath !== target.path && isMonacoLoaded();

  const toggleHunk = (i: number): void =>
    setCollapsedHunks((prev) => (prev.includes(i) ? prev.filter((x) => x !== i) : [...prev, i]));

  // Comments line up with the code column: past both number columns and the
  // marker inline, a little in from the edge in split.
  const reviewed = useDiffComments({
    path: target.path,
    base: target.reviewBase ?? 'head',
    parsed: target.image || binary ? null : parsed,
    inset: style === 'inline' ? 'pl-[102px] pr-4' : 'px-3',
  });
  const comments = target.reviewBase && !target.image && !binary ? reviewed : null;
  const pickFor = (h: number, j: number): LinePick =>
    comments
      ? { selected: comments.isSelected(h, j), onPick: (extend) => comments.pick(h, j, extend) }
      : {};

  // ONE flat, keyed row list - not hunk > line > comment nesting - so the open
  // composer (always keyed `composer`) is moved, never re-created, when the
  // agent's edits shift its lines or renumber its hunk: the text field keeps
  // its caret, focus and any half-typed character. It reads `parsed` from the
  // render rather than taking it as an argument: react-hooks' immutability
  // rule reads a call with an argument as one that may mutate it, and
  // `parsed` is a hook input.
  const bodyRows = (): ReactNode[] => {
    const diff = parsed;
    if (!diff) return [];
    const out: ReactNode[] = [];
    const before = foldedBefore(diff.hunks[0]);
    if (before > 0) out.push(<Fold key="fold:start">{`··· ${before} unchanged lines ···`}</Fold>);
    diff.hunks.forEach((hunk, i) => {
      const collapsed = collapsedHunks.includes(i);
      const between = i > 0 ? foldedBetween(diff.hunks[i - 1], hunk) : 0;
      if (between > 0) {
        out.push(<Fold key={`fold:${i}`}>{`··· ${between} unchanged lines ···`}</Fold>);
      }
      out.push(
        <HunkHeader
          key={`hunk:${i}`}
          hunk={hunk}
          collapsed={collapsed}
          comments={comments?.hunkCount(i) ?? 0}
          onToggle={() => toggleHunk(i)}
          canApply={canApply}
          staged={target.staged}
          busy={busy}
          onDiscard={() => void discardHunk(hunk)}
          onApply={() => git.applyHunk(hunk.patch, target.staged ? 'unstage' : 'stage')}
        />,
      );
      if (collapsed) return;
      if (style === 'inline') {
        hunk.lines.forEach((line, j) => {
          out.push(
            <InlineLine
              key={`line:${i}:${j}`}
              line={line}
              tokens={tokensByLine?.get(line)}
              {...pickFor(i, j)}
            />,
          );
          if (comments) out.push(...comments.after(i, j));
        });
        return;
      }
      // Split: row by row (not one column per side), so a comment can open
      // full-width under the row its lines end on. Where each row's lines sit
      // in the hunk - one pass, not an indexOf per row (a long hunk
      // re-renders on every keystroke).
      const lineIndex = comments ? new Map(hunk.lines.map((l, k) => [l, k] as const)) : null;
      splitRows(hunk).forEach((row, j) => {
        const left = row.left ? (lineIndex?.get(row.left) ?? -1) : -1;
        const right = row.right ? (lineIndex?.get(row.right) ?? -1) : -1;
        out.push(
          <div key={`row:${i}:${j}`} className="flex w-full">
            <div className="min-w-0 flex-1">
              <SplitCell
                line={row.left}
                tokens={row.left ? tokensByLine?.get(row.left) : undefined}
                {...(left >= 0 ? pickFor(i, left) : {})}
              />
            </div>
            <div className="w-px shrink-0 self-stretch bg-border" />
            <div className="min-w-0 flex-1">
              <SplitCell
                line={row.right}
                tokens={row.right ? tokensByLine?.get(row.right) : undefined}
                {...(right >= 0 && right !== left ? pickFor(i, right) : {})}
              />
            </div>
          </div>,
        );
        if (comments && left >= 0) out.push(...comments.after(i, left));
        if (comments && right >= 0 && right !== left) out.push(...comments.after(i, right));
      });
    });
    if (comments) out.push(...comments.outdated);
    out.push(<Fold key="fold:end">···</Fold>);
    return out;
  };

  async function discardHunk(hunk: DiffHunk): Promise<void> {
    const ok = await confirmDialog({
      title: 'Discard this hunk?',
      description: 'The lines revert to their last staged state. This can’t be undone.',
      confirmLabel: 'Discard hunk',
      destructive: true,
    });
    if (ok) git.applyHunk(hunk.patch, 'discard');
  }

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
          {target.path}
        </span>
        <span
          className={cn(
            'shrink-0 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-bold',
            letterClass(letter),
          )}
        >
          {letter}
        </span>
        {!target.image && parsed && parsed.adds > 0 && (
          <span className="shrink-0 font-mono text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold text-success">
            +{parsed.adds}
          </span>
        )}
        {!target.image && parsed && parsed.dels > 0 && (
          <span className="shrink-0 font-mono text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold text-destructive">
            −{parsed.dels}
          </span>
        )}
        <div className="min-w-0 flex-1" />
        {!target.image && (
          <div className="flex shrink-0 items-center gap-0.5 rounded-md border border-border bg-muted p-0.5">
            {(['inline', 'split'] as const).map((s) => (
              <button
                key={s}
                type="button"
                aria-pressed={style === s}
                onClick={() => onStyleChange(s)}
                className={cn(
                  'rounded-sm px-2.5 py-[3px] text-[length:calc(10px*var(--ui-font-scale,1))] capitalize transition-colors',
                  style === s
                    ? 'bg-background font-semibold text-foreground'
                    : 'font-medium text-foreground-muted hover:text-foreground',
                )}
              >
                {s}
              </button>
            ))}
          </div>
        )}
        <button
          type="button"
          aria-label="Close diff"
          title="Close diff"
          onClick={onClose}
          className="flex size-6 shrink-0 items-center justify-center rounded-sm text-foreground-muted transition-colors hover:bg-muted hover:text-foreground"
        >
          <X className="size-[13px]" />
        </button>
      </div>

      {/* Body - the diff content; the only place the Changes font applies. */}
      <div
        ref={scrollRef}
        data-testid="diff-scroller"
        className={cn('min-h-0 flex-1 overflow-auto', DIFF_SCROLLER)}
        style={fontStyle}
      >
        {loadError ? (
          <Fold>{loadError}</Fold>
        ) : target.image ? (
          <ChangesImageDiff image={target.image} path={target.path} />
        ) : binary ? (
          <Fold>Binary file - no text diff.</Fold>
        ) : parsed == null ? (
          <Fold>Loading diff…</Fold>
        ) : parsed.hunks.length === 0 ? (
          <Fold>No changes in this file.</Fold>
        ) : (
          // Inline rows scroll sideways, so they sit on a canvas as wide as the
          // widest line (see diff-layout.ts); split cells truncate instead and
          // must stay viewport-wide.
          <div className={cn(style === 'inline' && DIFF_CANVAS, holdBody && 'invisible')}>
            {bodyRows()}
          </div>
        )}
      </div>
      {comments && <ReviewBar />}
    </div>
  );
}
