import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Archive, Cloud, GitMerge, Pencil, TriangleAlert, X } from 'lucide-react';
import { FilePath } from '@renderer/components/file-path';
import { useGit } from './git-context';
import {
  changesKey,
  useRememberedRef,
  useRememberedScroll,
  useRememberedState,
} from './remembered';
import { fileGlyph, letterClass } from '@renderer/lib/git/glyphs';
import { stashBranch, stashRefName } from './stash';
import type { GitCommit, GitCommitFile, GitRewordInfo } from '@renderer/lib/git/types';
import { exactDateTime, relativeShort } from '@renderer/lib/format';
import { useNow } from '@renderer/lib/use-now';
import { cn } from '@renderer/lib/utils';

/** Soft subject-length guide (the counter turns amber past it, never blocks). */
const SUBJECT_SOFT_LIMIT = 72;

/** Why the subject can't be edited, for the meta block's hover tooltip. */
const REWORD_BLOCKED_TIP: Record<NonNullable<GitRewordInfo['reason']>, string> = {
  'in-progress': 'Read-only - finish the merge or rebase in progress first',
  detached: 'Read-only - check out a branch to reword commits',
  'merge-commit': "Read-only - merge commits can't be reworded",
  'not-on-branch': "Read-only - commit isn't on the checked-out branch",
  'merges-between': 'Read-only - a merge sits between this commit and HEAD',
};

/**
 * The right panel while a commit is selected in the graph: the commit's
 * subject/author/sha plus every file it touched (vs its first parent). Replaces
 * the staged/unstaged working-tree panel until the selection is cleared; a file
 * click opens that file's change in the diff area.
 *
 * When the commit is safely rewritable (on the checked-out branch, merge-free
 * history - see main/git.ts probeReword) the meta block doubles as a
 * click-to-edit reword field: hover tints it and shows a pencil, a click
 * swaps the subject for an input (Enter saves, Esc cancels).
 */
export function ChangesCommitDetail({
  commit,
  activePath,
  onOpenFile,
  onClose,
}: {
  commit: GitCommit;
  /** Path whose commit diff is open in the content area, to highlight its row. */
  activePath: string | null;
  /** `base` overrides which commit the file's diff loads from - a stash's
   * untracked files live in its third-parent commit, not the stash itself. */
  onOpenFile: (file: GitCommitFile, base?: { sha: string; parent: string | null }) => void;
  onClose: () => void;
}) {
  const git = useGit();
  const now = useNow();
  const [files, setFiles] = useState<GitCommitFile[] | null>(null);
  const [untrackedPaths, setUntrackedPaths] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [reword, setReword] = useState<GitRewordInfo | null>(null);
  // A reword being typed is kept per commit: leaving the Changes tool
  // unmounts this panel, and the edit used to be dropped with it.
  const at = (part: string): string => changesKey(git.cwd, 'commit', commit.sha, part);
  const [editing, setEditing] = useRememberedState(at('rewording'), false);
  const [draft, setDraft] = useRememberedState(at('rewordDraft'), '');
  // The HEAD the reword probe last ran under - see the probe below.
  const probedHeadRef = useRememberedRef<string | null | undefined>(at('probedHead'), undefined);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const filesScroll = useRememberedScroll<HTMLDivElement>(
    at('files'),
    files != null || error != null,
  );

  const parent = commit.parents[0] ?? null;
  const headSha = git.log?.headSha ?? null;

  // The selected "commit" may be a stash node from the graph - same sha as
  // its stash entry. It renders as a stash: STASH header, no reword, and the
  // untracked files from the stash's third parent merged into the file list.
  const stash = git.refs?.stashes.find((s) => s.sha === commit.sha) ?? null;
  const untrackedSha = stash ? (commit.parents[2] ?? null) : null;

  // A commit's file list is immutable - load once per selected sha. For a
  // stash, the diff vs first parent misses untracked files (they live in a
  // separate parentless commit) - list that commit's tree too, as additions.
  useEffect(() => {
    let live = true;
    setFiles(null);
    setUntrackedPaths(new Set());
    setError(null);
    void Promise.all([
      git.loadCommitFiles(commit.sha, parent),
      untrackedSha ? git.loadCommitFiles(untrackedSha, null) : null,
    ]).then(([main, extra]) => {
      if (!live) return;
      if (main.error) setError(main.error);
      if (!main.files) return;
      const extraFiles = extra?.files ?? [];
      setFiles([...main.files, ...extraFiles]);
      setUntrackedPaths(new Set(extraFiles.map((f) => f.path)));
    });
    return () => {
      live = false;
    };
    // loadCommitFiles is stable per repo root.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commit.sha, parent, untrackedSha]);

  // Rewordability depends on where HEAD is, so re-probe when history moves
  // (headSha changes) - not just per selected sha. Errors stay silent: the
  // affordance simply doesn't appear, and the save path re-checks anyway.
  // A stash isn't rewordable - its message isn't a commit subject to edit.
  useEffect(() => {
    let live = true;
    setReword(null);
    // History moved under an open edit: it is off. A remount under the same
    // HEAD (the tool closed and opened again) keeps it.
    if (stash || probedHeadRef.current !== headSha) setEditing(false);
    probedHeadRef.current = headSha;
    if (stash) return;
    void git.loadRewordInfo(commit.sha).then((r) => {
      if (live && r.info) setReword(r.info);
    });
    return () => {
      live = false;
    };
    // loadRewordInfo is stable per repo root.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commit.sha, headSha, stash != null]);

  // After a reword the provider re-points the selection at the rewritten
  // commit (new sha, new subject), so `commit` is always current.
  const subject = commit.subject;
  const canEdit = reword?.eligible === true && git.busy == null;

  const startEdit = () => {
    if (!canEdit || editing) return;
    setDraft(subject);
    setEditing(true);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  };

  const cancelEdit = () => setEditing(false);

  const saveEdit = async () => {
    const next = draft.trim();
    if (!next || next === subject) {
      setEditing(false);
      return;
    }
    const r = await git.reword(commit.sha, next);
    if (r.ok) setEditing(false);
    // On failure the editor stays open; the error shows in the dock banner.
  };

  const saving = git.busy === 'reword';

  return (
    <div className="flex w-full min-w-0 flex-col bg-surface">
      {/* Head */}
      <div className="flex shrink-0 items-center justify-between border-b border-border px-3 py-2.5">
        <div className="flex items-center gap-2">
          <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground-subtle">
            {stash ? 'STASH' : 'COMMIT'}
          </span>
          <span className="rounded-full border border-border bg-muted px-[7px] py-px font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-foreground-muted">
            {stash ? stashRefName(stash) : commit.sha.slice(0, 7)}
          </span>
        </div>
        <button
          type="button"
          aria-label="Back to the working tree"
          title="Back to the working tree"
          onClick={onClose}
          className="text-foreground-muted transition-colors hover:text-foreground"
        >
          <X className="size-3" />
        </button>
      </div>

      {/* Meta - doubles as the inline reword editor when the commit is rewritable. */}
      {editing ? (
        <div className="flex shrink-0 flex-col gap-2 border-b border-border px-3 py-2.5">
          <input
            ref={inputRef}
            value={draft}
            disabled={saving}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void saveEdit();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                cancelEdit();
              }
            }}
            aria-label="Commit message"
            className="w-full rounded-md border border-ring bg-input px-2.5 py-[7px] text-xs font-medium leading-snug text-foreground outline-none placeholder:text-foreground-muted disabled:opacity-60"
          />
          <div className="flex items-center justify-between font-mono text-[length:calc(9px*var(--ui-font-scale,1))] text-foreground-subtle">
            <span>↵ save · esc cancel</span>
            <span className={cn(draft.trim().length > SUBJECT_SOFT_LIMIT && 'text-warning')}>
              {draft.trim().length}/{SUBJECT_SOFT_LIMIT}
            </span>
          </div>
          {reword?.onRemote && (
            <p className="flex items-start gap-1.5 text-[length:calc(10px*var(--ui-font-scale,1))] leading-snug text-warning">
              <TriangleAlert className="mt-px size-[11px] shrink-0" />
              <span>On the remote - saving rewrites history (force push)</span>
            </p>
          )}
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              disabled={saving}
              onClick={cancelEdit}
              className="rounded-sm px-2.5 py-1 text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted transition-colors hover:bg-muted hover:text-foreground disabled:opacity-60"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving || !draft.trim()}
              onClick={() => void saveEdit()}
              className="rounded-sm bg-primary px-2.5 py-1 text-[length:calc(11px*var(--ui-font-scale,1))] font-medium text-primary-foreground transition-colors hover:bg-primary-hover disabled:opacity-60"
            >
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
          <p className="truncate font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-muted">
            {commit.email ? `${commit.author} (${commit.email})` : commit.author}
          </p>
          <p className="truncate font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
            {exactDateTime(commit.time * 1000)} · {relativeShort(new Date(commit.time * 1000), now)}{' '}
            ago
          </p>
        </div>
      ) : (
        <div
          {...(canEdit
            ? {
                role: 'button',
                tabIndex: 0,
                title: 'Edit the commit message',
                onClick: startEdit,
                onKeyDown: (e: ReactKeyboardEvent) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    startEdit();
                  }
                },
              }
            : reword?.reason
              ? { title: REWORD_BLOCKED_TIP[reword.reason] }
              : {})}
          className={cn(
            'group flex shrink-0 flex-col gap-1 border-b border-border px-3 py-2.5 outline-none transition-colors',
            canEdit && 'cursor-pointer hover:bg-muted/40',
          )}
        >
          <p className="flex items-start gap-1.5 text-xs font-medium leading-snug text-foreground">
            {!stash && commit.parents.length > 1 && (
              <GitMerge className="mt-px size-3 shrink-0 text-foreground-subtle" />
            )}
            <span className="min-w-0 break-words">{subject}</span>
            {canEdit && (
              <Pencil className="mt-px size-3 shrink-0 text-foreground-muted opacity-0 transition-opacity group-hover:opacity-100" />
            )}
          </p>
          <p className="truncate font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-muted">
            {commit.email ? `${commit.author} (${commit.email})` : commit.author}
          </p>
          <p className="truncate font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
            {exactDateTime(commit.time * 1000)} · {relativeShort(new Date(commit.time * 1000), now)}{' '}
            ago
          </p>
          {reword?.onRemote && (
            <p className="flex items-center gap-1.5 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
              <Cloud className="size-[11px] shrink-0" />
              Pushed to origin
            </p>
          )}
          {stash && (
            <p className="flex items-center gap-1.5 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
              <Archive className="size-[11px] shrink-0 text-stash" />
              {(() => {
                const branch = stashBranch(stash.message);
                const from = branch ? `Stashed from ${branch}` : 'Stashed changes';
                const n = untrackedPaths.size;
                return n > 0 ? `${from} · ${n} untracked file${n === 1 ? '' : 's'}` : from;
              })()}
            </p>
          )}
        </div>
      )}

      {/* Files */}
      <div className="flex items-center gap-1.5 px-3 pb-1 pt-2">
        <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground">
          FILES
        </span>
        {files && (
          <span className="rounded-full bg-muted px-1.5 py-px font-mono text-[length:calc(9px*var(--ui-font-scale,1))] font-semibold text-foreground-muted">
            {files.length}
          </span>
        )}
      </div>
      <div ref={filesScroll} className="min-h-0 flex-1 overflow-y-auto pb-2">
        {error ? (
          <p className="break-words px-3 py-1 font-mono text-[length:calc(1em_-_1px)] text-destructive">
            {error}
          </p>
        ) : files == null ? (
          <p className="px-3 py-1 font-mono text-[length:calc(1em_-_1px)] text-foreground-subtle">
            Loading…
          </p>
        ) : files.length === 0 ? (
          <p className="px-3 py-1 font-mono text-[length:calc(1em_-_1px)] text-foreground-subtle">
            No file changes (vs first parent).
          </p>
        ) : (
          files.map((f) => {
            const { icon: Icon, iconClass } = fileGlyph(f.letter);
            // A stash's untracked file diffs against its own (parentless)
            // third-parent commit - the stash's tree doesn't contain it.
            const base =
              untrackedSha != null && untrackedPaths.has(f.path)
                ? { sha: untrackedSha, parent: null }
                : undefined;
            return (
              <div
                key={f.path}
                role="button"
                tabIndex={0}
                title={f.origPath ? `${f.origPath} → ${f.path}` : f.path}
                onClick={() => onOpenFile(f, base)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onOpenFile(f, base);
                  }
                }}
                className={cn(
                  'flex w-full cursor-pointer items-center gap-1.5 py-1 pl-[18px] pr-3 text-left outline-none',
                  activePath === f.path ? 'bg-accent' : 'hover:bg-muted/40',
                )}
              >
                <Icon className={cn('size-3 shrink-0', iconClass)} />
                <FilePath
                  path={f.path}
                  muted={f.letter === 'D'}
                  className="min-w-0 flex-1 font-mono font-medium"
                />
                <span
                  className={cn(
                    'shrink-0 font-mono text-[length:calc(1em_-_1px)] font-bold',
                    letterClass(f.letter),
                  )}
                >
                  {f.letter}
                </span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
