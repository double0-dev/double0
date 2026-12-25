import { useCallback, useEffect, useRef, useState } from 'react';
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';
import {
  Check,
  ChevronDown,
  PencilLine,
  ChevronRight,
  File as FileIcon,
  Loader2,
  Minus,
  Plus,
  Sparkles,
  Trash2,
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
import { Checkbox } from '@renderer/components/ui/checkbox';
import { confirmDialog } from '@renderer/components/ui/confirm-dialog';
import { FilePath } from '@renderer/components/file-path';
import { consumeCommitFocusRequest, onCommitFocusRequest } from './commit-focus';
import { useGit } from './git-context';
import {
  changesKey,
  useRememberedRef,
  useRememberedScroll,
  useRememberedState,
} from './remembered';
import { continueLabel } from './history-actions';
import { fileGlyph, letterClass } from '@renderer/lib/git/glyphs';
import { commitIdentityMismatch, useIntegrationSnapshot } from '../integrations/state';
import { splitStatusFiles, statusLetter, type GitFileStatus } from '@renderer/lib/git/types';
import { cn } from '@renderer/lib/utils';
import { useReviewScope } from '@renderer/lib/review/review-scope';
import {
  cancelCommitDraft,
  dismissCommitDraft,
  draftPtyIds,
  startCommitDraft,
  draftUnavailableReason,
  showDraftError,
  takeCommitDraft,
  useCommitDraft,
  useDraftAvailability,
} from './ship-drafts';
import { getDraftSettings } from './draft-settings';
import { RequestOfferBar } from './request-offer-bar';

/** What the commit panel asks the view to open in the diff area. */
export type DiffRequest = { file: GitFileStatus; staged: boolean };

function FileRow({
  file,
  staged,
  selected,
  onOpen,
  onAction,
  onDiscard,
}: {
  file: GitFileStatus;
  staged: boolean;
  selected: boolean;
  onOpen: () => void;
  onAction: () => void;
  onDiscard: () => void;
}) {
  const letter = statusLetter(file, staged);
  const { icon: Icon, iconClass } = fileGlyph(letter);
  // A file that was never committed (untracked, or a staged add) is "deleted"
  // rather than "reverted" when its changes are removed.
  const isNew = file.untracked || file.index === 'A';
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          role="button"
          tabIndex={0}
          title={file.path}
          onClick={onOpen}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onOpen();
            }
          }}
          className={cn(
            'group/filerow flex w-full cursor-pointer items-center gap-1.5 py-1 pl-[18px] pr-3 text-left outline-none',
            selected ? 'bg-accent' : 'hover:bg-muted/40',
          )}
        >
          <Icon className={cn('size-3 shrink-0', iconClass)} />
          {/* Directory muted, file name emphasised; only the directory
              truncates until the name alone no longer fits (see FilePath). */}
          <FilePath
            path={file.path}
            muted={letter === 'D'}
            className="min-w-0 flex-1 font-mono font-medium"
          />
          {/* The status letter swaps for the stage/unstage button while the row
              is mouse-hovered - hover only, so a selected row
              shows its letter again once the mouse leaves. The button is exactly
              as tall as the letter's old slot, so the row height never jumps. */}
          <span
            className={cn(
              'shrink-0 font-mono text-[length:calc(1em_-_1px)] font-bold group-hover/filerow:hidden',
              letterClass(letter),
            )}
          >
            {letter}
          </span>
          <button
            type="button"
            title={staged ? 'Unstage file' : 'Stage file'}
            onClick={(e) => {
              e.stopPropagation();
              onAction();
            }}
            className={cn(
              'hidden h-4 shrink-0 items-center rounded-md border px-[7px] font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold leading-none transition-colors group-hover/filerow:flex',
              staged
                ? 'border-destructive/45 bg-destructive/10 text-destructive hover:border-destructive/70 hover:bg-destructive/20'
                : 'border-success/45 bg-success/10 text-success hover:border-success/70 hover:bg-success/20',
            )}
          >
            {staged ? 'Unstage' : 'Stage'}
          </button>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={onOpen}>
          <FileIcon />
          Open file
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          variant="destructive"
          // Defer to the next tick so the context menu finishes closing (and
          // releases Radix's `body { pointer-events: none }` lock) before the
          // confirm dialog opens - opening a modal synchronously here strands
          // that lock and freezes the whole app.
          onSelect={() => setTimeout(onDiscard, 0)}
        >
          {isNew ? <Trash2 /> : <Undo2 />}
          {isNew ? 'Delete file' : 'Discard changes'}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/**
 * The Changes view's right-hand commit panel: unstaged / staged file lists with
 * per-file and bulk stage controls, and the commit message box. Clicking a file
 * opens its diff in the content area (via `onOpenDiff`).
 */
/** A section header's button label, dropped (icon only, the title says it)
 *  once the panel is too narrow for both labels beside the section name -
 *  they pushed Stage all past the panel's right edge. */
const NARROW_HIDDEN = '@max-[22rem]:hidden';

/** The two file sections' panels; their sizes are remembered under `changes-commit-sections`. */
const SECTION_PANELS = ['unstaged', 'staged'];

export function ChangesCommitPanel({
  onOpenDiff,
  selected,
}: {
  onOpenDiff: (request: DiffRequest) => void;
  /** The file diff currently open, to highlight its row. */
  selected: DiffRequest | null;
}) {
  const git = useGit();
  const { status } = git;
  const sectionsLayout = useDefaultLayout({
    id: 'changes-commit-sections',
    panelIds: SECTION_PANELS,
  });
  // Everything typed or toggled here is kept per checkout: opening another
  // rail tool closes the Changes overlay and unmounts this panel, and the
  // message being written used to go with it (remembered.ts).
  const at = (part: string): string => changesKey(git.cwd, 'commit', part);
  const [summary, setSummary] = useRememberedState(at('summary'), '');
  const [description, setDescription] = useRememberedState(at('description'), '');
  const [unstagedOpen, setUnstagedOpen] = useRememberedState(at('unstagedOpen'), true);
  const [stagedOpen, setStagedOpen] = useRememberedState(at('stagedOpen'), true);
  // Amend last commit and what its prefill wrote (see toggleAmend).
  const [amend, setAmend] = useRememberedState(at('amend'), false);
  const amendFillRef = useRememberedRef<{ summary: string; description: string } | null>(
    at('amendFill'),
    null,
  );
  const summaryRef = useRef<HTMLInputElement>(null);

  // Warn when the repo would commit as someone other than the connected
  // account (main pins the identity into local config, so this only fires when
  // something overrode it). The action force-repins and refreshes the status.
  const integrationSnap = useIntegrationSnapshot();
  const identityMismatch = commitIdentityMismatch(
    integrationSnap,
    git.projectId,
    status?.userEmail,
    git.cwd,
  );
  const [repinning, setRepinning] = useState(false);
  function repinIdentity(): void {
    if (!git.cwd || repinning) return;
    setRepinning(true);
    void window.api.integrations
      .repinIdentity(git.cwd)
      .then((r) => {
        if (r.ok) git.refresh();
      })
      .finally(() => setRepinning(false));
  }

  // The "Stage & commit" shortcut drops the user straight into the message box.
  // Focus on the request event, and once on mount in case the request landed
  // while this panel (and the Changes overlay) was still opening.
  const focusSummary = useCallback(() => {
    const el = summaryRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);
  useEffect(() => {
    if (consumeCommitFocusRequest()) focusSummary();
    return onCommitFocusRequest(() => {
      consumeCommitFocusRequest();
      focusSummary();
    });
  }, [focusSummary]);

  const { unstaged, staged } = splitStatusFiles(status?.files ?? []);
  const unstagedScroll = useRememberedScroll<HTMLDivElement>(at('unstaged'), status != null);
  const stagedScroll = useRememberedScroll<HTMLDivElement>(at('staged'), status != null);
  const dirty = (status?.files.length ?? 0) > 0;

  // A commit just finished cleanly (busy was 'commit', now idle, no error): the
  // message belongs to that commit - reset the box.
  const prevBusy = useRef(git.busy);
  useEffect(() => {
    if (prevBusy.current === 'commit' && git.busy === null && git.error === null) {
      setSummary('');
      setDescription('');
      setAmend(false);
      amendFillRef.current = null;
      // A draft still waiting was for the changes just committed - it must
      // not fill the now empty box.
      if (git.cwd) dismissCommitDraft(git.cwd);
    }
    prevBusy.current = git.busy;
  }, [git.busy, git.error, git.cwd, amendFillRef, setAmend, setDescription, setSummary]);

  // Amend last commit. Ticking it fills
  // the box with HEAD's message - only into an empty box, so nothing typed is
  // lost - and unticking clears that fill again if it is still untouched. The
  // commit then folds the staged files into HEAD (or, with nothing staged,
  // only rewrites its message).
  const headSha = git.log?.headSha ?? null;
  const operation = status?.operation ?? null;
  // Each tick gets a number: a prefill that resolves after an untick (or a
  // later tick) is stale and must not land.
  const amendRequest = useRef(0);
  async function toggleAmend(next: boolean): Promise<void> {
    setAmend(next);
    const request = ++amendRequest.current;
    if (!next) {
      const fill = amendFillRef.current;
      if (fill && summary === fill.summary && description === fill.description) {
        setSummary('');
        setDescription('');
      }
      amendFillRef.current = null;
      return;
    }
    if (!headSha || summary.trim() || description.trim()) return;
    const r = await git.loadCommitMessage(headSha);
    if (request !== amendRequest.current || r.subject == null) return;
    const fill = { summary: r.subject, description: r.body ?? '' };
    amendFillRef.current = fill;
    setSummary(fill.summary);
    setDescription(fill.description);
  }
  // A merge / cherry-pick / revert waiting for its commit is continued, never
  // amended - and a HEAD that went away (unborn) has nothing to amend.
  useEffect(() => {
    if (amend && (operation || !headSha)) setAmend(false);
  }, [amend, operation, headSha, setAmend]);

  // While a merge/cherry-pick awaits its commit, prefill the summary with
  // git's prepared message (MERGE_MSG) - once per message and only into an
  // empty box, so nothing the user typed (or cleared) is overwritten. If the
  // merge goes away with the prefill untouched (aborted in a terminal), the
  // box empties again.
  const mergeMsg = status?.mergeMsg ?? null;
  const appliedMergeMsgRef = useRememberedRef<string | null>(at('appliedMergeMsg'), null);
  useEffect(() => {
    if (mergeMsg) {
      if (mergeMsg !== appliedMergeMsgRef.current && summary.trim() === '') {
        appliedMergeMsgRef.current = mergeMsg;
        setSummary(mergeMsg);
      }
    } else if (appliedMergeMsgRef.current) {
      if (summary === appliedMergeMsgRef.current) setSummary('');
      appliedMergeMsgRef.current = null;
    }
  }, [mergeMsg, summary, appliedMergeMsgRef, setSummary]);

  async function discardAll(): Promise<void> {
    const ok = await confirmDialog({
      title: 'Discard all unstaged changes?',
      description:
        'Tracked files revert to their last staged state. Untracked files move to the Trash.',
      confirmLabel: 'Discard changes',
      destructive: true,
    });
    if (ok) git.discardAll();
  }

  async function discardFile(file: GitFileStatus): Promise<void> {
    const isNew = file.untracked || file.index === 'A';
    const ok = await confirmDialog(
      isNew
        ? {
            title: `Delete ${file.path}?`,
            description: 'This new file isn’t committed anywhere and will be moved to the Trash.',
            confirmLabel: 'Delete file',
            destructive: true,
          }
        : {
            title: `Discard changes to ${file.path}?`,
            description: 'The file reverts to its last committed state. Your changes will be lost.',
            confirmLabel: 'Discard changes',
            destructive: true,
          },
    );
    if (ok) git.discardFiles([file.path]);
  }

  // Unresolved conflicts block committing (git would refuse anyway).
  const hasConflicts = (status?.files ?? []).some((f) => f.conflicted);
  const canCommit =
    (staged.length > 0 || amend) && summary.trim().length > 0 && git.busy === null && !hasConflicts;
  const shortHead = headSha?.slice(0, 7) ?? '';

  // A commit message draft from the user's own Claude Code.
  // It lands only in an empty box; over
  // anything typed it waits as "Use draft" below, never overwriting.
  const reviewScope = useReviewScope();
  const draft = useCommitDraft(git.cwd);
  const canDraft =
    git.cwd !== null &&
    (staged.length > 0 || amend) &&
    git.busy === null &&
    !hasConflicts &&
    draft.status !== 'running';
  // Claude Code where the repository lives - the button says so before a click.
  const unavailable = draftUnavailableReason(useDraftAvailability(git.cwd));
  function requestDraft(): void {
    if (!git.cwd || !canDraft) return;
    // Unavailable: say why under the box instead of running.
    if (unavailable) return showDraftError(git.cwd, false, unavailable);
    void startCommitDraft({
      root: git.cwd,
      amend,
      ptyIds: draftPtyIds(reviewScope?.getLayout() ?? null),
      model: getDraftSettings().model,
      description: getDraftSettings().description,
    });
  }
  const boxEmpty = summary.trim() === '' && description.trim() === '';
  const applyDraft = useCallback(() => {
    if (!git.cwd) return;
    const text = takeCommitDraft(git.cwd);
    if (!text) return;
    setSummary(text.summary);
    setDescription(text.description);
    // The fill is the user's text from here on: unticking Amend keeps it.
    amendFillRef.current = null;
    requestAnimationFrame(() => {
      summaryRef.current?.focus();
      summaryRef.current?.select();
    });
  }, [git.cwd, setSummary, setDescription, amendFillRef]);
  useEffect(() => {
    if (draft.status === 'ready' && boxEmpty) applyDraft();
  }, [draft.status, boxEmpty, applyDraft]);
  // The operation waiting for this commit, if any - its button reads Continue
  // cherry-pick / Continue revert / Commit merge, with Abort beside it.
  const continuing = continueLabel(operation) ?? (mergeMsg ? 'Commit merge' : null);

  async function abortOperation(): Promise<void> {
    const what = operation ?? 'merge';
    const ok = await confirmDialog({
      title: `Abort the ${what}?`,
      description: 'The branch and your files go back to how they were before it started.',
      confirmLabel: `Abort ${what}`,
      destructive: true,
    });
    if (ok) void git.abortMerge();
  }

  return (
    <div className="@container flex w-full min-w-0 flex-col bg-surface">
      {/* Head */}
      <div className="flex shrink-0 items-center border-b border-border px-3 py-2.5">
        <div className="flex items-center gap-2">
          <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground-subtle">
            COMMIT
          </span>
          {dirty && (
            <span className="rounded-full border border-warning/20 bg-warning/[0.08] px-1.5 py-px font-mono text-[length:calc(9px*var(--ui-font-scale,1))] font-semibold text-warning">
              WIP
            </span>
          )}
        </div>
      </div>

      {/* File lists. With both sections open they form a vertical PanelGroup
          with a draggable divider (sizes persisted); with one collapsed, the
          open section simply takes the remaining height. */}
      {(() => {
        const unstagedHeader = (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 px-3 pb-1 pt-2">
            <button
              type="button"
              onClick={() => setUnstagedOpen((v) => !v)}
              className="flex items-center gap-1.5"
            >
              {unstagedOpen ? (
                <ChevronDown className="size-[11px] text-foreground-muted" />
              ) : (
                <ChevronRight className="size-[11px] text-foreground-muted" />
              )}
              <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground">
                UNSTAGED
              </span>
              <span className="rounded-full bg-muted px-1.5 py-px font-mono text-[length:calc(9px*var(--ui-font-scale,1))] font-semibold text-foreground-muted">
                {unstaged.length}
              </span>
            </button>
            <div className="flex-1" />
            {unstaged.length > 0 && (
              <>
                <button
                  type="button"
                  aria-label="Discard all unstaged changes"
                  title="Discard all unstaged changes"
                  onClick={() => void discardAll()}
                  className="flex shrink-0 items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-[3px] font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-foreground-muted shadow-sm transition-colors hover:border-destructive/70 hover:bg-destructive/15 hover:text-destructive"
                >
                  <Undo2 className="size-3" />
                  <span className={NARROW_HIDDEN}>Discard all</span>
                </button>
                <button
                  type="button"
                  aria-label="Stage all unstaged changes"
                  title="Stage all unstaged changes"
                  onClick={() => git.stagePaths(unstaged.map((f) => f.path))}
                  className="flex shrink-0 items-center gap-1 rounded-md border border-success/45 bg-success/10 px-2 py-[3px] font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-success shadow-sm transition-colors hover:border-success/70 hover:bg-success/20"
                >
                  <Plus className="size-3" />
                  <span className={NARROW_HIDDEN}>Stage all</span>
                </button>
              </>
            )}
          </div>
        );
        const stagedHeader = (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 px-3 pb-1 pt-2">
            <button
              type="button"
              onClick={() => setStagedOpen((v) => !v)}
              className="flex items-center gap-1.5"
            >
              {stagedOpen ? (
                <ChevronDown className="size-[11px] text-foreground-muted" />
              ) : (
                <ChevronRight className="size-[11px] text-foreground-muted" />
              )}
              <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground">
                STAGED
              </span>
              <span className="rounded-full bg-muted px-1.5 py-px font-mono text-[length:calc(9px*var(--ui-font-scale,1))] font-semibold text-foreground-muted">
                {staged.length}
              </span>
            </button>
            <div className="flex-1" />
            {staged.length > 0 && (
              <button
                type="button"
                aria-label="Unstage all staged changes"
                title="Unstage all staged changes"
                onClick={() =>
                  git.unstagePaths(
                    staged.flatMap((f) => (f.origPath ? [f.path, f.origPath] : [f.path])),
                  )
                }
                className="flex shrink-0 items-center gap-1 rounded-md border border-destructive/45 bg-destructive/10 px-2 py-[3px] font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-destructive shadow-sm transition-colors hover:border-destructive/70 hover:bg-destructive/20"
              >
                <Minus className="size-3" />
                <span className={NARROW_HIDDEN}>Unstage all</span>
              </button>
            )}
          </div>
        );
        const unstagedList = (
          <div ref={unstagedScroll} className="min-h-0 flex-1 overflow-y-auto">
            {unstaged.map((f) => (
              <FileRow
                key={`u:${f.path}`}
                file={f}
                staged={false}
                selected={selected?.staged === false && selected.file.path === f.path}
                onOpen={() => onOpenDiff({ file: f, staged: false })}
                onAction={() => git.stagePaths([f.path])}
                onDiscard={() => void discardFile(f)}
              />
            ))}
            {unstaged.length === 0 && (
              <p className="px-3 py-1 font-mono text-[length:calc(1em_-_1px)] text-foreground-subtle">
                No unstaged changes.
              </p>
            )}
          </div>
        );
        const stagedList = (
          <div ref={stagedScroll} className="min-h-0 flex-1 overflow-y-auto">
            {staged.map((f) => (
              <FileRow
                key={`s:${f.path}`}
                file={f}
                staged
                selected={selected?.staged === true && selected.file.path === f.path}
                onOpen={() => onOpenDiff({ file: f, staged: true })}
                onAction={() => git.unstagePaths(f.origPath ? [f.path, f.origPath] : [f.path])}
                onDiscard={() => void discardFile(f)}
              />
            ))}
            {staged.length === 0 && (
              <p className="px-3 py-1 font-mono text-[length:calc(1em_-_1px)] text-foreground-subtle">
                Nothing staged yet.
              </p>
            )}
          </div>
        );

        if (unstagedOpen && stagedOpen) {
          return (
            <Group
              orientation="vertical"
              defaultLayout={sectionsLayout.defaultLayout}
              onLayoutChanged={sectionsLayout.onLayoutChanged}
              className="min-h-0 flex-1 pb-2"
            >
              <Panel
                id="unstaged"
                defaultSize="50%"
                minSize="15%"
                className="flex min-h-0 flex-col"
              >
                {unstagedHeader}
                {unstagedList}
              </Panel>
              <Separator
                className={cn(
                  'relative h-1 cursor-row-resize bg-border transition-colors',
                  'data-[separator=hover]:bg-primary/60 data-[separator=active]:bg-primary',
                )}
              />
              <Panel id="staged" defaultSize="50%" minSize="15%" className="flex min-h-0 flex-col">
                {stagedHeader}
                {stagedList}
              </Panel>
            </Group>
          );
        }
        return (
          <div className="flex min-h-0 flex-1 flex-col pb-2">
            <div className={cn('flex flex-col', unstagedOpen ? 'min-h-0 flex-1' : 'shrink-0')}>
              {unstagedHeader}
              {unstagedOpen && unstagedList}
            </div>
            <div className={cn('flex flex-col', stagedOpen ? 'min-h-0 flex-1' : 'shrink-0')}>
              {stagedHeader}
              {stagedOpen && stagedList}
            </div>
          </div>
        );
      })()}

      {/* Commit box */}
      <div className="flex shrink-0 flex-col gap-2 border-t border-border p-3">
        <div className="flex items-center gap-2">
          <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground-subtle">
            COMMIT MESSAGE
          </span>
          <span className="min-w-0 flex-1" />
          {draft.status === 'running' ? (
            <>
              <span className="flex items-center gap-1 text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
                <Loader2 className="size-3 animate-spin" />
                Drafting…
              </span>
              <button
                type="button"
                onClick={() => git.cwd && cancelCommitDraft(git.cwd)}
                className="text-[length:calc(11px*var(--ui-font-scale,1))] font-medium text-foreground-muted hover:text-foreground"
              >
                Cancel
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={!canDraft}
              onClick={requestDraft}
              aria-disabled={unavailable ? true : undefined}
              title={
                unavailable ??
                `Write a message from the staged changes with Claude Code (${getDraftSettings().model || 'haiku'})`
              }
              className="flex shrink-0 items-center gap-1 rounded-md border border-border px-1.5 py-[2px] text-[length:calc(11px*var(--ui-font-scale,1))] font-medium text-foreground-muted transition-colors hover:border-border-strong hover:text-foreground disabled:pointer-events-none disabled:opacity-50 aria-disabled:opacity-50"
            >
              <Sparkles className="size-3" />
              Draft
            </button>
          )}
        </div>
        <input
          ref={summaryRef}
          value={summary}
          onChange={(e) => setSummary(e.target.value)}
          placeholder="Summary (required)"
          spellCheck={false}
          className="w-full rounded-md border border-border bg-input px-2.5 py-[7px] font-mono text-xs font-medium text-foreground outline-none placeholder:text-foreground-muted focus:border-border-strong"
        />
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Description"
          spellCheck={false}
          className="h-16 w-full resize-none rounded-md border border-border bg-input px-2.5 py-2 font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground outline-none placeholder:text-foreground-muted focus:border-border-strong"
        />
        {draft.status === 'ready' && !boxEmpty && (
          <div className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-2">
            <p className="truncate font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground">
              {draft.draft.summary}
            </p>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={applyDraft}
                className="text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold text-primary hover:underline"
              >
                Use draft
              </button>
              <button
                type="button"
                onClick={() => git.cwd && dismissCommitDraft(git.cwd)}
                className="text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted hover:text-foreground"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}
        {draft.status === 'error' && (
          <div role="alert" className="flex items-start gap-1.5">
            <TriangleAlert className="mt-px size-3 shrink-0 text-destructive" />
            <p className="min-w-0 flex-1 text-[length:calc(11px*var(--ui-font-scale,1))] leading-snug text-foreground-muted">
              {draft.error}
            </p>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => git.cwd && dismissCommitDraft(git.cwd)}
              className="text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted hover:text-foreground"
            >
              Dismiss
            </button>
          </div>
        )}
        {identityMismatch && (
          <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-2.5 py-2">
            <TriangleAlert className="mt-px size-3 shrink-0 text-warning" />
            <div className="flex min-w-0 flex-col gap-1">
              <p className="text-[length:calc(11px*var(--ui-font-scale,1))] leading-relaxed text-foreground-muted">
                Commits here are authored as{' '}
                <span className="break-all font-mono">{status?.userEmail}</span>, not the connected
                account.
              </p>
              <button
                type="button"
                disabled={repinning}
                onClick={repinIdentity}
                className="self-start text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold text-warning hover:underline"
              >
                {repinning ? 'Fixing…' : `Commit as ${identityMismatch.email}`}
              </button>
            </div>
          </div>
        )}
        {headSha && !operation && (
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox checked={amend} onCheckedChange={(v) => void toggleAmend(v === true)} />
            <span className="text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground">
              Amend last commit
            </span>
            <span className="min-w-0 flex-1" />
            <span className="font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle">
              {shortHead}
            </span>
          </label>
        )}
        {amend && status?.headPushed && (
          <div
            role="note"
            className="flex items-start gap-1.5 rounded-md border border-warning/25 bg-warning/10 px-2 py-1.5"
          >
            <TriangleAlert className="mt-px size-3 shrink-0 text-warning" />
            <p className="text-[length:calc(11px*var(--ui-font-scale,1))] leading-snug text-foreground">
              {shortHead} is on {status.upstream ?? 'the remote'}. After amending, the next push has
              to force.
            </p>
          </div>
        )}
        <div className="flex gap-2">
          {continuing && operation && (
            <button
              type="button"
              disabled={git.busy !== null}
              onClick={() => void abortOperation()}
              className="shrink-0 rounded-md border border-border px-3 py-2 text-xs font-medium text-foreground transition-colors hover:border-border-strong disabled:opacity-50"
            >
              Abort
            </button>
          )}
          <button
            type="button"
            disabled={!canCommit}
            onClick={() => git.commit(summary.trim(), description.trim(), { amend })}
            className={cn(
              'flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground transition-colors',
              canCommit ? 'hover:bg-primary-hover' : 'cursor-default opacity-50',
            )}
          >
            {amend ? <PencilLine className="size-[13px]" /> : <Check className="size-[13px]" />}
            {git.busy === 'commit'
              ? amend
                ? 'Amending…'
                : 'Committing…'
              : hasConflicts
                ? 'Resolve conflicts to commit'
                : continuing
                  ? continuing
                  : amend
                    ? staged.length > 0
                      ? `Amend ${shortHead} with ${staged.length} file${staged.length === 1 ? '' : 's'}`
                      : `Amend message of ${shortHead}`
                    : staged.length > 0
                      ? `Commit changes to ${staged.length} file${staged.length === 1 ? '' : 's'}`
                      : 'Commit changes'}
          </button>
        </div>
        <RequestOfferBar />
      </div>
    </div>
  );
}
