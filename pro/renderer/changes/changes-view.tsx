import { useCallback, useEffect, useRef, useState } from 'react';
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';
import { ArrowDown, ArrowUp, CircleAlert, FileDiff, GitBranch } from 'lucide-react';
import { useGit, type ChangesOpenDiff } from './git-context';
import { parseUnifiedDiff, type ParsedDiff } from '@renderer/lib/git/diff';
import { stashRefName } from './stash';
import { isImagePath } from '@renderer/lib/image-files';
import { statusLetter, type GitCommit, type GitCommitFile } from '@renderer/lib/git/types';
import { relativeShort } from '@renderer/lib/format';
import { useNow } from '@renderer/lib/use-now';
import { usePersistedState } from '@renderer/lib/use-persisted-state';
import { ChangesGraph } from './changes-graph';
import {
  ChangesDiff,
  type DiffStyle,
  type DiffViewTarget,
  type ImageDiffSpec,
} from './changes-diff';
import { ChangesCommitPanel, type DiffRequest } from './changes-commit-panel';
import { ChangesCommitDetail } from './changes-commit-detail';
import { ChangesMerge } from './changes-merge';
import { MergeRequestPanel } from './merge-request-panel';
import { useMergeRequests } from './merge-requests-context';
import { RequestOfferBar } from './request-offer-bar';
import { CloneRepoEntry } from './clone-repo-entry';

import { DIFF_STYLE_KEY } from './diff-style';

/** `raw` is the patch `parsed` came from - a refresh that returns the same
 * patch keeps this state (see the load effect). */
type DiffState = {
  raw: string | null;
  parsed: ParsedDiff | null;
  binary: boolean;
  error: string | null;
};

const DIFF_LOADING: DiffState = { raw: null, parsed: null, binary: false, error: null };

/** What the diff area is showing: a working-tree/index diff, one commit's
 * file, or the merge-conflict resolver for an unmerged file. */
type ViewDiff = ChangesOpenDiff;

/** Which git blobs (or working-tree file) hold the old/new picture, so an image
 * change previews as before → after instead of a text diff. A null side means
 * the version doesn't exist (added has no before, deleted has no after). */
function imageSpec(diff: ViewDiff): ImageDiffSpec | undefined {
  const path = diff.kind === 'commit' ? diff.path : diff.request.file.path;
  if (!isImagePath(path)) return undefined;
  if (diff.kind === 'commit') {
    return {
      before:
        diff.letter === 'A' || !diff.parent
          ? null
          : { kind: 'git', spec: `${diff.parent}:${diff.origPath ?? path}` },
      after: diff.letter === 'D' ? null : { kind: 'git', spec: `${diff.sha}:${path}` },
    };
  }
  const { file, staged } = diff.request;
  if (staged) {
    // Index vs HEAD: new is the staged blob, old is the committed one.
    return {
      before:
        file.index === 'A' ? null : { kind: 'git', spec: `HEAD:${file.origPath ?? file.path}` },
      after: file.index === 'D' ? null : { kind: 'git', spec: `:0:${file.path}` },
    };
  }
  // Working tree vs index: new is the file on disk, old is the index blob.
  return {
    before: file.untracked ? null : { kind: 'git', spec: `:0:${file.path}` },
    after: file.worktree === 'D' ? null : { kind: 'worktree', path: file.path },
  };
}

/** Normalize either diff source into what the viewer renders. */
function toViewTarget(diff: ViewDiff): DiffViewTarget {
  if (diff.kind === 'commit') {
    return {
      path: diff.path,
      letter: diff.letter,
      canApply: false,
      staged: false,
      image: imageSpec(diff),
      reviewBase: `commit:${diff.sha}`,
    };
  }
  const { file, staged } = diff.request;
  if (diff.kind === 'merge') {
    return { path: file.path, letter: '!', canApply: false, staged: false };
  }
  return {
    path: file.path,
    letter: statusLetter(file, staged),
    canApply: !file.untracked && !file.conflicted,
    staged,
    image: imageSpec(diff),
    reviewBase: staged ? 'staged' : 'unstaged',
  };
}

/**
 * The content area while the rail's Changes tool is open: commit graph (or a
 * file diff) beside the right panel - the staged/unstaged working tree, or the
 * selected commit's files - over a git status bar. The terminal surface stays
 * mounted (hidden) behind this; closing Changes returns to it untouched.
 */
/** The content split's panels; their sizes are remembered under `changes-content`. */
const CONTENT_PANELS = ['main', 'side'];

export function ChangesView() {
  const git = useGit();
  const contentLayout = useDefaultLayout({ id: 'changes-content', panelIds: CONTENT_PANELS });
  const { status, refs } = git;
  const now = useNow();

  // A selected commit swaps the right panel to its file list; null = working
  // tree. Lives in the provider so a rail tab switch doesn't reset it.
  const { selectedCommit, setSelectedCommit } = git;
  // An MR picked in the dock takes the right panel until a graph row is
  // clicked (its branch tip is revealed in the graph meanwhile).
  const mrs = useMergeRequests();
  const selectedMr = mrs?.selected ?? null;
  const clearMr = mrs?.select;
  // The selection may be a stash node - the status bar names it as one.
  const selectedStash = selectedCommit
    ? (refs?.stashes.find((s) => s.sha === selectedCommit.sha) ?? null)
    : null;
  // The open diff lives in the provider like the selected commit: opening
  // another rail tool (Sessions) closes this overlay and unmounts the view,
  // and coming back must find the same file open.
  const { openDiff: diff, setOpenDiff: setDiff } = git;
  const [diffState, setDiffState] = useState<DiffState>(DIFF_LOADING);
  const [diffStyle, setDiffStyle] = usePersistedState<DiffStyle>(
    DIFF_STYLE_KEY,
    (raw) => (raw === 'split' ? 'split' : 'inline'),
    (v) => v,
  );

  // Whether the open working-tree diff's last load had hunks (see the drain
  // effect). A diff restored on mount counts as having had them: one that was
  // staged or discarded away while the view was gone closes on its first load
  // instead of sitting on an empty view.
  const hadHunks = useRef(diff?.kind === 'worktree');

  const startDiff = useCallback(
    (next: ViewDiff | null): void => {
      setDiffState(DIFF_LOADING);
      hadHunks.current = false;
      setDiff(next);
    },
    [setDiff],
  );

  /** Graph row click: toggle the selection; any open diff belongs to the old
   * context. Stable identity - the graph's memoized rows receive it. */
  const selectCommit = useCallback(
    (commit: GitCommit | null): void => {
      setSelectedCommit((prev) => (commit && commit.sha === prev?.sha ? null : commit));
      startDiff(null);
      clearMr?.(null);
    },
    [startDiff, setSelectedCommit, clearMr],
  );

  /** A revealed commit (a fresh commit, a tag click in the dock): select
   * exactly it. Never a toggle - the graph consumes one reveal request from an
   * effect that can run twice for it (React re-runs mount effects in dev, and
   * the graph mounts fresh whenever the reveal closed a diff), and toggling
   * would deselect the commit the first run just selected. */
  const revealSelectCommit = useCallback(
    (commit: GitCommit): void => {
      setSelectedCommit((prev) => (prev?.sha === commit.sha ? prev : commit));
    },
    [setSelectedCommit],
  );

  /** Conflicted files open the merge resolver instead of a plain diff. */
  function openWorktreeDiff(request: DiffRequest): void {
    startDiff({ kind: request.file.conflicted ? 'merge' : 'worktree', request });
  }

  function openCommitFile(
    file: GitCommitFile,
    base?: { sha: string; parent: string | null },
  ): void {
    if (!selectedCommit) return;
    // `base` redirects the diff - a stash's untracked files live in the
    // stash's third-parent commit, not in the selected sha itself.
    startDiff({
      kind: 'commit',
      sha: base?.sha ?? selectedCommit.sha,
      parent: base ? base.parent : (selectedCommit.parents[0] ?? null),
      path: file.path,
      origPath: file.origPath ?? null,
      letter: file.letter,
    });
  }

  // (Re)load the open diff - when the target changes, and (for working-tree
  // diffs) whenever the repo moves under it (status identity changes per tick).
  // Commit diffs are immutable - reloading them per tick would spawn a
  // pointless `git diff` on every refresh, so they only load on target change.
  // The merge view owns its own data (and must not reload per tick - it would
  // drop the user's picks).
  const worktreeStatus = diff?.kind === 'worktree' ? status : null;
  useEffect(() => {
    if (!diff || diff.kind === 'merge') return;
    let live = true;
    const load =
      diff.kind === 'worktree'
        ? git.loadDiff(diff.request.file.path, {
            staged: diff.request.staged,
            untracked: diff.request.file.untracked,
          })
        : git.loadCommitDiff(diff.path, diff.sha, diff.parent);
    void load.then((r) => {
      if (!live) return;
      if (r.error) {
        setDiffState({ raw: null, parsed: null, binary: false, error: r.error });
        return;
      }
      const raw = r.diff ?? '';
      const binary = r.binary ?? false;
      // A tick that finds the same patch keeps the parsed diff: a fresh parse
      // resets the diff's syntax colors, so the rows blinked plain on every
      // repo refresh while an agent worked on other files.
      setDiffState((prev) =>
        prev.parsed && prev.raw === raw && prev.binary === binary && prev.error == null
          ? prev
          : { raw, parsed: parseUnifiedDiff(raw), binary, error: null },
      );
    });
    return () => {
      live = false;
    };
    // The loaders are stable per repo; worktreeStatus is the refresh signal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [diff, worktreeStatus]);

  // When an open WORKING-TREE diff drains (its last hunk staged/unstaged/
  // discarded away), return to the graph rather than sitting on an empty view.
  useEffect(() => {
    if (diff?.kind === 'commit' || diff?.kind === 'merge') return;
    // Only a loaded patch counts - a restored diff starts out loading.
    if (!diffState.parsed) return;
    const count = diffState.parsed.hunks.length;
    if (count === 0 && hadHunks.current && !diffState.binary) setDiff(null);
    hadHunks.current = count > 0;
  }, [diffState, diff?.kind, setDiff]);

  // An open merge view follows the file's conflict state: resolved (here via
  // Save, or out in a terminal) means there's nothing left to merge - leave.
  useEffect(() => {
    if (diff?.kind !== 'merge' || status == null || !status.repo) return;
    const stillConflicted = status.files.some(
      (f) => f.path === diff.request.file.path && f.conflicted,
    );
    if (!stillConflicted) setDiff(null);
  }, [status, diff, setDiff]);

  // A reveal request (tag click in the dock) targets the graph - close any
  // open diff so the graph is mounted to consume it. The merge view is
  // exempt: it holds the user's unsaved picks (the reveal waits instead).
  useEffect(() => {
    if (git.reveal && diff && diff.kind !== 'merge') startDiff(null);
  }, [git.reveal, diff, startDiff]);

  // A branch-drop merge (dock panel) hit conflicts: open the resolver on the
  // first conflicted file. The nonce stays pending until the refreshed status
  // actually carries the conflict entries.
  const handledMergeNonce = useRef(0);
  useEffect(() => {
    if (git.mergeViewNonce === handledMergeNonce.current) return;
    const file = status?.files.find((f) => f.conflicted);
    if (!file) return;
    handledMergeNonce.current = git.mergeViewNonce;
    startDiff({ kind: 'merge', request: { file, staged: false } });
  }, [git.mergeViewNonce, status, startDiff]);

  const conflicts = status?.files.filter((f) => f.conflicted).length ?? 0;
  const changed = status?.files.length ?? 0;
  const branchLabel = status?.branch ?? (status?.detached ? 'detached HEAD' : '-');

  // No project folder, or the folder isn't a repo: the graph/commit UI has
  // nothing to show - say so instead (the dock panel mirrors this message).
  if (git.cwd == null || (status != null && !status.repo)) {
    return (
      <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-2 bg-background px-6 text-center">
        <GitBranch className="size-5 text-foreground-subtle" />
        <p className="text-[length:calc(11px*var(--ui-font-scale,1))] leading-snug text-foreground-muted">
          {git.cwd == null
            ? 'This session has no project folder.'
            : 'This project folder isn’t a git repository.'}
        </p>
        {git.cwd != null && status != null ? (
          <div className="mt-1">
            <CloneRepoEntry />
          </div>
        ) : null}
      </div>
    );
  }

  return (
    // Base font size for the Changes chrome (graph, commit panel, file lists,
    // toolbars, status bar): 11px scaled by the app font so its em-relative text
    // follows the global font. The diff body overrides this with its own font.
    <div className="flex min-w-0 flex-1 flex-col bg-background text-[length:calc(11px*var(--ui-font-scale,1))]">
      {/* Graph/diff beside the commit panel, with a draggable divider so the
          panel can be widened to reveal full file paths (size persisted). */}
      <Group
        orientation="horizontal"
        defaultLayout={contentLayout.defaultLayout}
        onLayoutChanged={contentLayout.onLayoutChanged}
        className="min-h-0 flex-1"
      >
        <Panel id="main" defaultSize="72%" minSize="30%" className="flex min-w-0">
          {diff?.kind === 'merge' ? (
            <ChangesMerge path={diff.request.file.path} onClose={() => startDiff(null)} />
          ) : diff ? (
            <ChangesDiff
              target={toViewTarget(diff)}
              parsed={diffState.parsed}
              binary={diffState.binary}
              loadError={diffState.error}
              style={diffStyle}
              onStyleChange={setDiffStyle}
              onClose={() => startDiff(null)}
            />
          ) : (
            <ChangesGraph
              selectedSha={selectedCommit?.sha ?? null}
              onSelectCommit={selectCommit}
              onRevealCommit={revealSelectCommit}
            />
          )}
        </Panel>
        {/* A 4px grab area like the commit panel's section divider: the 1px
            line was nearly impossible to hit, so the side panel (commit, a
            commit's details, a merge request) looked fixed. */}
        <Separator
          className={
            'w-1 shrink-0 cursor-col-resize bg-border transition-colors ' +
            'data-[separator=hover]:bg-primary/60 data-[separator=active]:bg-primary'
          }
        />
        <Panel id="side" defaultSize="28%" minSize="16%" maxSize="75%" className="flex min-w-0">
          {selectedMr ? (
            <MergeRequestPanel
              mr={selectedMr}
              context={mrs?.context ?? null}
              onClose={() => mrs?.select(null)}
              activePath={diff?.kind === 'commit' ? diff.path : null}
              // The MR's own diff: its source tip against where it left the
              // target - a commit-kind diff between those two commits.
              onOpenFile={(file, range) =>
                startDiff({
                  kind: 'commit',
                  sha: range.head,
                  parent: range.base,
                  path: file.path,
                  origPath: file.origPath ?? null,
                  letter: file.letter,
                })
              }
            />
          ) : selectedCommit ? (
            // After a merge from the request panel the panel closes onto a
            // commit, and the tree is clean - no commit box, where the offer
            // to switch to the target otherwise sits. It goes on top here.
            <div className="flex w-full min-w-0 flex-col">
              {mrs?.merged && (
                <RequestOfferBar frame="shrink-0 border-b border-border bg-surface px-3 py-2" />
              )}
              <div className="flex min-h-0 flex-1">
                <ChangesCommitDetail
                  commit={selectedCommit}
                  activePath={diff?.kind === 'commit' ? diff.path : null}
                  onOpenFile={openCommitFile}
                  onClose={() => selectCommit(null)}
                />
              </div>
            </div>
          ) : (
            <ChangesCommitPanel
              onOpenDiff={openWorktreeDiff}
              selected={diff && diff.kind !== 'commit' ? diff.request : null}
            />
          )}
        </Panel>
      </Group>

      {/* Git status bar (replaces the terminal surface's bar while Changes is open) */}
      <div className="flex h-6 shrink-0 items-center gap-2.5 border-t border-border bg-surface px-3 font-mono text-[length:calc(11px*var(--ui-font-scale,1))] font-medium text-foreground-muted">
        <span className="flex items-center gap-1">
          <GitBranch className="size-[11px] text-primary" />
          {branchLabel}
        </span>
        {status?.upstream != null && (
          <span className="flex items-center gap-[3px]">
            <ArrowUp className="size-2.5 text-foreground-subtle" />
            {status.ahead}
            <ArrowDown className="size-2.5 text-foreground-subtle" />
            {status.behind}
          </span>
        )}
        <span className="flex items-center gap-1">
          <FileDiff className="size-[11px]" />
          {changed} changed
        </span>
        {conflicts > 0 && (
          <span className="flex items-center gap-1">
            <CircleAlert className="size-[11px] text-warning" />
            {conflicts} conflict{conflicts === 1 ? '' : 's'}
          </span>
        )}
        <div className="flex-1" />
        <span className="text-primary">
          {diff
            ? diff.kind === 'merge'
              ? 'Merge'
              : 'Diff'
            : selectedMr
              ? mrs?.context?.provider === 'github'
                ? 'Pull request'
                : 'Merge request'
              : selectedCommit
                ? selectedStash
                  ? 'Stash'
                  : 'Commit'
                : 'Graph'}
        </span>
        <span className="max-w-64 truncate">
          {diff
            ? toViewTarget(diff).path
            : selectedMr
              ? `${mrs?.context?.provider === 'github' ? '#' : '!'}${selectedMr.number} · ${selectedMr.title}`
              : selectedCommit
                ? selectedStash
                  ? `${stashRefName(selectedStash)} ${selectedCommit.subject}`
                  : `${selectedCommit.sha.slice(0, 7)} ${selectedCommit.subject}`
                : (git.graphRef ?? 'All branches')}
        </span>
        {refs?.fetchedAt != null && (
          <span>Fetched {relativeShort(new Date(refs.fetchedAt), now)} ago</span>
        )}
        {diff
          ? diffState.parsed && (
              <span>
                +{diffState.parsed.adds} −{diffState.parsed.dels}
              </span>
            )
          : git.logTotal != null && <span>{git.logTotal} commits</span>}
      </div>
    </div>
  );
}
