import {
  Fragment,
  useRef,
  useState,
  type DragEventHandler,
  type MouseEvent,
  type MouseEventHandler,
  type ReactNode,
  type Ref,
} from 'react';
import { createPortal } from 'react-dom';
import { DndContext, DragOverlay, closestCenter, type Modifier } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import {
  Archive,
  ArrowDownToLine,
  ArrowUpToLine,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  Ellipsis,
  Eye,
  Folder,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitBranchPlus,
  GitPullRequest,
  GitPullRequestCreateArrow,
  GripVertical,
  PackageOpen,
  Pencil,
  RefreshCw,
  Search,
  Tag,
  Trash2,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useLiveQuery } from '@tanstack/react-db';
import { alertDialog, confirmDialog } from '@renderer/components/ui/confirm-dialog';
import { RepoPicker } from './repo-picker';
import { GIT_REPO_TOOL } from '@renderer/lib/git/repo-choice';
import { agentSessionsCollection } from '@renderer/lib/collections';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu';
import { buildBranchTree, type BranchTreeNode } from './branch-tree';
import {
  SECTION_ORDER_KEY,
  decodeSectionOrder,
  moveSection,
  type DockSectionId,
} from './dock-sections';
import {
  toggleFolder as toggleCollapsedFolder,
  toggleSection,
  useDockCollapse,
} from './dock-collapse';
import { usePersistedState } from '@renderer/lib/use-persisted-state';
import { useSortableList } from '@renderer/lib/use-sortable-list';
import { Sortable } from '@renderer/components/ui/sortable';
import { tagOnRemote } from './refs';
import { useGit } from './git-context';
import { changesKey, useRememberedScroll, useRememberedState } from './remembered';
import type { GitBranch as BranchInfo } from '@renderer/lib/git/types';
import { activeWorktree } from '@renderer/lib/git/worktree';
import { cn } from '@renderer/lib/utils';
import { HoverScrollText } from '@renderer/components/hover-scroll-text';
import { NewBranchDialog } from './new-branch-dialog';
import { NewTagDialog } from './new-tag-dialog';
import { RenameBranchDialog, SetUpstreamDialog } from './branch-dialogs';
import { StashDialog } from './stash-dialog';
import { StashMenuItems } from './stash-menu-items';
import { TagMenuItems } from './tag-menu-items';
import { MergeRequestsSection } from './merge-requests-section';
import { TasksSection } from '../tasks/changes-tasks-section';
import { useMergeRequests } from './merge-requests-context';
import { newMergeRequestUrl, providerWords } from './merge-requests-view';
import { CreateRequestDialog } from './create-request-dialog';
import { CloneRepoHeaderButton } from './clone-repo-entry';

/** No capped section expanded. */
const NONE_SHOWN: string[] = [];

type SectionId = DockSectionId;

/** What a section header spreads to become the drag handle for its section. */
export type SectionHandle = Record<string, unknown> & {
  onClickCapture?: (e: MouseEvent) => void;
};

const SECTION_LABELS: Record<DockSectionId, string> = {
  local: 'LOCAL',
  remote: 'REMOTE',
  worktrees: 'WORKTREES',
  mrs: 'MERGE REQUESTS',
  tasks: 'TASKS',
  stashes: 'STASHES',
  tags: 'TAGS',
};

/** Sections only move up and down - the ghost never drifts sideways. */
const verticalOnly: Modifier = ({ transform }) => ({ ...transform, x: 0 });

/** DataTransfer type for dragging a local branch row (drop = merge). */
const BRANCH_MIME = 'application/x-double0-branch';

/** Drag/drop wiring a TreeRow spreads onto its root (local branch rows). */
type RowDragProps = {
  draggable?: boolean;
  onDragStart?: DragEventHandler<HTMLDivElement>;
  onDragEnd?: DragEventHandler<HTMLDivElement>;
  onDragOver?: DragEventHandler<HTMLDivElement>;
  onDragLeave?: DragEventHandler<HTMLDivElement>;
  onDrop?: DragEventHandler<HTMLDivElement>;
};

/** Push/pull failures that a hosting integration (Settings → Changes) would solve. */
const AUTH_ERROR_RE =
  /permission denied \(publickey\)|authentication failed|could not read from remote/i;

/** Rows a section renders before folding the rest behind "Show more" - big
 * repos can carry thousands of remote branches/tags, and mounting them all
 * makes the whole panel sluggish. The filter always searches everything. */
const SECTION_CAP = 50;

/** Left inset (px) of a depth-0 tree row, and the per-level step. Branches that
 * group under a folder (LOCAL `feature/x`) and remote branches both indent by
 * one step; nested folders keep stepping. Fixed px - the inset doesn't scale
 * with the ui font, same as before this was a tree. */
const ROW_INSET = 26;
const ROW_STEP = 16;

function CountPill({ value }: { value: number }) {
  return (
    <span className="rounded-full bg-muted px-1.5 py-px font-mono text-[length:calc(9px*var(--ui-font-scale,1))] font-semibold text-foreground-muted">
      {value}
    </span>
  );
}

function SectionHeader({
  label,
  count,
  open,
  onToggle,
  handle,
}: {
  label: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  /** Drag handle props: the header reorders its section. */
  handle?: SectionHandle;
}) {
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <button
      {...handle}
      type="button"
      title="Click to collapse or expand, drag to move the section"
      onClick={onToggle}
      className="flex w-full items-center gap-1.5 px-3 pb-1 pt-2 text-left"
    >
      <Chevron className="size-[11px] shrink-0 text-foreground-muted" />
      <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground">
        {label}
      </span>
      <CountPill value={count} />
    </button>
  );
}

function TreeRow({
  icon: Icon,
  iconClass,
  name,
  nameClass,
  meta,
  metaClass,
  depth = 0,
  active = false,
  title,
  onClick,
  onDoubleClick,
  onContextMenu,
  trailing,
  dragProps,
  dropping = false,
}: {
  icon: LucideIcon;
  iconClass?: string;
  name: string;
  nameClass?: string;
  meta?: string;
  metaClass?: string;
  /** Nesting level: 0 = top of a section, +1 per folder / remote. Drives the
   * left inset (ROW_INSET + depth·ROW_STEP). */
  depth?: number;
  active?: boolean;
  title?: string;
  onClick?: () => void;
  onDoubleClick?: () => void;
  /** Branch rows: arms the shared context menu before it opens. */
  onContextMenu?: MouseEventHandler<HTMLDivElement>;
  /** Extra row-end content (solo eye, hover actions). */
  trailing?: ReactNode;
  /** Branch rows: draggable, and a drop target for merges. */
  dragProps?: RowDragProps;
  /** A dragged branch is hovering this row (drop = merge into it). */
  dropping?: boolean;
}) {
  return (
    <div
      title={title ?? name}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
      {...dragProps}
      data-hover-scroll-root
      style={{ paddingLeft: ROW_INSET + depth * ROW_STEP }}
      className={cn(
        'group flex items-center gap-1.5 py-1 pr-3',
        active ? 'bg-accent' : 'hover:bg-muted/40',
        (onClick || onDoubleClick) && 'cursor-pointer',
        dropping && 'bg-primary/15 outline-1 -outline-offset-1 outline-primary',
      )}
    >
      <Icon className={cn('size-3 shrink-0', iconClass ?? 'text-foreground-muted')} />
      <HoverScrollText
        className={cn('min-w-0 flex-1 font-mono', nameClass ?? 'font-medium text-foreground-muted')}
      >
        {name}
      </HoverScrollText>
      {meta && (
        // The meta shares the row with the name, so it must give way: a
        // worktree row puts a whole branch name here, and a main checkout on
        // a long one (`ur-2746-mobile-tour-stops-list-shows-…`) is wider than
        // the dock. Fixed-width, it squeezed the name to nothing and the row
        // read as a stray branch line - the checkout looked missing. Capped at
        // half the row and truncating, the name keeps the other half; the
        // tooltip carries the full text, and hovering slides the rest in.
        <HoverScrollText
          className={cn(
            'min-w-0 max-w-[50%] font-mono text-[length:calc(1em_-_1px)] font-semibold',
            metaClass ?? 'text-foreground-subtle',
          )}
        >
          {meta}
        </HoverScrollText>
      )}
      {trailing}
    </div>
  );
}

function PanelMessage({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
      <GitPullRequest className="size-5 text-foreground-subtle" />
      <p className="text-[length:calc(11px*var(--ui-font-scale,1))] leading-snug text-foreground-muted">
        {children}
      </p>
    </div>
  );
}

/**
 * The dock's Changes panel (the rail's git tool): repo refs - local/remote
 * branches, worktrees, stashes, tags - above-the-fold sync actions and a ref
 * filter. The heavier graph/diff/commit UI lives in the content area
 * (changes-view.tsx); both read the same GitProvider.
 *
 * WORKTREES rows read like the branch rows above them - a click reveals in the
 * graph, a double-click acts - and here acting points the whole tool at that
 * checkout: status, refs, graph and every action follow it (see
 * git-provider.tsx). Sessions play no part: a worktree is a checkout of this
 * repo, browsable whether or not anyone happens to be working in it.
 */
export function ChangesDockPanel() {
  const git = useGit();
  const { status, refs } = git;
  const treeScroll = useRememberedScroll<HTMLDivElement>(
    changesKey(git.cwd, 'dock', 'tree'),
    refs != null,
  );
  // Which listed checkout the tool is reporting on - the session's own folder
  // until a row is picked. Containment decides, not equality: a session can be
  // rooted in a subfolder of its checkout.
  const shownWorktree = activeWorktree(refs?.repo ? refs.worktrees : [], git.cwd);
  // Collapsed sections and LOCAL folders (`feature/`, by full path), kept per
  // project so a remount (tool switch, session switch) keeps them.
  const [collapse, setCollapse] = useDockCollapse(git.projectId);
  // The filter, the sections un-capped and the scroll offset are kept per
  // checkout: leaving the Changes tool unmounts this panel (remembered.ts).
  const [query, setQuery] = useRememberedState(changesKey(git.cwd, 'dock', 'query'), '');
  // All sessions - so removing a worktree can revert any session backed by it to
  // its project folder. Read via a ref inside the async (post-confirm) handler.
  const { data: allSessions } = useLiveQuery((q) => q.from({ session: agentSessionsCollection }));
  const sessionsRef = useRef(allSessions);
  sessionsRef.current = allSessions;

  const filter = query.trim().toLowerCase();
  const matches = (name: string): boolean => !filter || name.toLowerCase().includes(filter);
  // While filtering, every section opens so hits are never hidden.
  const isOpen = (id: SectionId): boolean => !!filter || !collapse.sections.includes(id);
  const toggle = (id: SectionId): void => setCollapse((prev) => toggleSection(prev, id));
  // A folder is open unless collapsed; filtering forces every folder open so
  // matches are never hidden behind a closed folder.
  const isFolderOpen = (path: string): boolean => !!filter || !collapse.folders.includes(path);
  const toggleFolder = (path: string): void =>
    setCollapse((prev) => toggleCollapsedFolder(prev, path));

  const changedCount = status?.files.length ?? 0;
  const stashCount = refs?.stashes.length ?? 0;
  const [newBranchOpen, setNewBranchOpen] = useState(false);
  const [newTagOpen, setNewTagOpen] = useState(false);

  // Section order: dragged by the headers, remembered per install.
  const [sectionOrder, setSectionOrder] = usePersistedState<DockSectionId[]>(
    SECTION_ORDER_KEY,
    decodeSectionOrder,
    (v) => JSON.stringify(v),
  );
  const sectionSort = useSortableList({
    items: sectionOrder,
    onReorder: (id, targetIndex) =>
      setSectionOrder((prev) => moveSection(prev, id as DockSectionId, targetIndex)),
  });

  // "New branch from here…" on a branch row (local or remote). One shared
  // ContextMenu wraps the whole ref tree; a branch row arms `menuBranchRef`
  // in its own (deeper, earlier) onContextMenu while the event bubbles, and
  // the trigger handler below opens the menu for it - or, for every other
  // surface (headers, worktrees, stashes…), suppresses Radix entirely.
  const menuBranchRef = useRef<string | null>(null);
  // The dialog's start point; null = current HEAD (the header's + button).
  // Stays set while the dialog animates out, same as the graph's menu.
  const [branchFrom, setBranchFrom] = useState<string | null>(null);

  // Runs BEFORE Radix's internal open handler (composeEventHandlers skips it
  // once the event is defaultPrevented) - only armed right-clicks open.
  // TAGS rows arm this one instead - the shared content then shows the tag's
  // items (push / delete) rather than the branch items.
  const menuTagRef = useRef<string | null>(null);
  // STASHES rows arm this one (the stash's index); LOCAL rows also set
  // menuLocalRef, which adds Rename / Set upstream to the branch items.
  const menuStashRef = useRef<number | null>(null);
  const menuLocalRef = useRef(false);
  // REMOTE rows also set this one, which adds "Delete from remote…".
  const menuRemoteRef = useRef<{ remote: string; branch: string } | null>(null);
  const [menuTarget, setMenuTarget] = useState<
    | {
        kind: 'branch';
        name: string;
        local: boolean;
        remote: { remote: string; branch: string } | null;
      }
    | { kind: 'tag'; name: string }
    | { kind: 'stash'; index: number }
    | null
  >(null);
  const onTreeContextMenu: MouseEventHandler<HTMLDivElement> = (e) => {
    const armedBranch = menuBranchRef.current;
    const armedTag = menuTagRef.current;
    const armedStash = menuStashRef.current;
    const local = menuLocalRef.current;
    const remote = menuRemoteRef.current;
    menuRemoteRef.current = null;
    menuBranchRef.current = null;
    menuTagRef.current = null;
    menuStashRef.current = null;
    menuLocalRef.current = false;
    if (armedBranch != null) {
      setBranchFrom(armedBranch);
      setMenuTarget({ kind: 'branch', name: armedBranch, local, remote });
    } else if (armedTag != null) {
      setMenuTarget({ kind: 'tag', name: armedTag });
    } else if (armedStash != null) {
      setMenuTarget({ kind: 'stash', index: armedStash });
    } else {
      e.preventDefault();
    }
  };
  const menuStash =
    menuTarget?.kind === 'stash'
      ? (refs?.stashes.find((st) => st.index === menuTarget.index) ?? null)
      : null;

  const [stashOpen, setStashOpen] = useState(false);
  // Rename / Set upstream act on the branch the menu was opened on.
  const [renameOpen, setRenameOpen] = useState(false);
  const [upstreamOpen, setUpstreamOpen] = useState(false);
  const menuBranchInfo =
    menuTarget?.kind === 'branch' && menuTarget.local
      ? (refs?.branches.find((b) => b.name === menuTarget.name) ?? null)
      : null;
  // New merge request: the provider's create page for a local branch that is
  // already on the remote (an unpushed one has nothing to open it from).
  const mergeRequests = useMergeRequests();
  // New merge request: a local branch the remote has (or the checked-out one,
  // which the dialog pushes first) - never the default branch itself.
  const currentBranch = git.status?.repo && !git.status.detached ? git.status.branch : null;
  const newMrUrl =
    menuBranchInfo &&
    (menuBranchInfo.upstream || menuBranchInfo.name === currentBranch) &&
    mergeRequests?.context?.available
      ? newMergeRequestUrl(mergeRequests.context, menuBranchInfo.name)
      : null;
  const [createFor, setCreateFor] = useState<string | null>(null);

  // Sections (or per-remote groups) the user un-capped this session.
  const [showAll, setShowAll] = useRememberedState<string[]>(
    changesKey(git.cwd, 'dock', 'showAll'),
    NONE_SHOWN,
  );

  /** Cap a section's rows unless expanded; filtering shows every match. */
  function capped<T>(key: string, list: T[]): { shown: T[]; hidden: number } {
    if (filter || showAll.includes(key) || list.length <= SECTION_CAP) {
      return { shown: list, hidden: 0 };
    }
    return { shown: list.slice(0, SECTION_CAP), hidden: list.length - SECTION_CAP };
  }

  function showAllRow(key: string, hidden: number, depth = 0): ReactNode {
    return (
      <button
        type="button"
        onClick={() => setShowAll((prev) => [...prev, key])}
        style={{ paddingLeft: ROW_INSET + depth * ROW_STEP }}
        className="flex w-full items-center gap-1.5 py-1 pr-3 text-left hover:bg-muted/40"
      >
        <Ellipsis className="size-3 shrink-0 text-foreground-muted" />
        <span className="min-w-0 flex-1 truncate font-mono font-medium text-foreground-subtle">
          Show {hidden} more…
        </span>
      </button>
    );
  }

  const localBranches = capped(
    'local',
    (refs?.branches ?? []).filter((b) => matches(b.name)),
  );
  // Group the shown branches into a folder tree (`feature/x` → folder `feature`
  // › leaf `x`); the cap stays on the flat list so the perf guard is unchanged.
  const localTree = buildBranchTree(localBranches.shown.map((b) => ({ name: b.name, value: b })));
  const tagList = capped(
    'tags',
    (refs?.tags ?? []).filter((t) => matches(t)),
  );

  const actionsDisabled = git.busy != null || !status?.repo;

  // --- branch drag-to-merge --------------------------------------------------
  // Dragging branch row X (local or remote) onto local row Y merges X into Y
  // (switching to Y first when it isn't current). The merge stops before its
  // commit; clean merges ask commit-now vs review-in-panel, conflicted ones open the merge
  // view on the first conflicted file (via the provider's mergeViewNonce).

  // dataTransfer.getData is unreadable during dragover, so the source rides a
  // ref for the duration of the drag; dropBranch highlights the hovered target.
  const dragBranch = useRef<string | null>(null);
  const [dropBranch, setDropBranch] = useState<string | null>(null);

  async function mergeBranch(source: string, target: string): Promise<void> {
    const targetIsCurrent = refs?.branches.some((b) => b.name === target && b.current) ?? false;
    const ok = await confirmDialog({
      title: `Merge “${source}” into “${target}”?`,
      description: targetIsCurrent
        ? `The changes from ${source} are merged into ${target}.`
        : `This switches to ${target} first, then merges ${source} into it.`,
      confirmLabel: 'Merge',
    });
    if (!ok) return;
    if (!targetIsCurrent) {
      const sw = await git.checkout(target);
      if (!sw.ok) return; // the error banner explains
    }
    const r = await git.merge(source);
    if (!r.ok) return;
    if (r.upToDate) {
      await alertDialog({
        title: 'Already up to date',
        description: `“${target}” already contains every commit of “${source}”.`,
      });
      return;
    }
    if (r.conflicts) {
      git.requestMergeView();
      return;
    }
    const message = r.message ?? `Merge branch '${source}' into ${target}`;
    const commit = await confirmDialog({
      title: 'Merge complete - commit now?',
      description:
        `Commits “${message}”. ` +
        '“Review first” keeps the merged files staged with the message prefilled, ' +
        'so you can look them over and commit from the panel.',
      confirmLabel: 'Commit merge',
      cancelLabel: 'Review first',
    });
    if (commit) await git.commitMerge();
  }

  function branchDragProps(name: string): RowDragProps {
    return {
      draggable: true,
      onDragStart: (e) => {
        dragBranch.current = name;
        e.dataTransfer.setData(BRANCH_MIME, name);
        e.dataTransfer.effectAllowed = 'move';
      },
      onDragEnd: () => {
        dragBranch.current = null;
        setDropBranch(null);
      },
      onDragOver: (e) => {
        if (dragBranch.current == null || dragBranch.current === name) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (dropBranch !== name) setDropBranch(name);
      },
      onDragLeave: () => setDropBranch((prev) => (prev === name ? null : prev)),
      onDrop: (e) => {
        e.preventDefault();
        const source = e.dataTransfer.getData(BRANCH_MIME) || dragBranch.current;
        dragBranch.current = null;
        setDropBranch(null);
        if (source && source !== name && git.busy == null) void mergeBranch(source, name);
      },
    };
  }

  // A remote row is a drag source only: dropped on a LOCAL row it merges the
  // remote-tracking branch into it. Remote rows take no drops - merging into
  // a remote branch is not a thing git does locally.
  function remoteDragProps(ref: string): RowDragProps {
    return {
      draggable: true,
      onDragStart: (e) => {
        dragBranch.current = ref;
        e.dataTransfer.setData(BRANCH_MIME, ref);
        e.dataTransfer.effectAllowed = 'move';
      },
      onDragEnd: () => {
        dragBranch.current = null;
        setDropBranch(null);
      },
    };
  }

  // `-d` first (safe); if git refuses because commits would be lost, ask again
  // and retry with `-D`.
  async function deleteBranch(name: string): Promise<void> {
    const ok = await confirmDialog({
      title: `Delete branch “${name}”?`,
      description: 'The local branch is removed. Its commits stay if another branch contains them.',
      confirmLabel: 'Delete branch',
      destructive: true,
    });
    if (!ok) return;
    const r = await git.deleteBranch(name, false);
    if (!r.ok && /not fully merged/i.test(r.error ?? '')) {
      const force = await confirmDialog({
        title: `“${name}” isn’t fully merged`,
        description:
          'Some of its commits aren’t on any other branch and would become unreachable. Delete it anyway?',
        confirmLabel: 'Delete anyway',
        destructive: true,
      });
      if (force) await git.deleteBranch(name, true);
      else git.clearError();
    }
  }

  // Deletes the branch ON the remote - a push, so it reaches everyone who
  // fetches. A local branch of the same name is left alone.
  async function deleteRemoteBranch(remote: string, branch: string): Promise<void> {
    const ok = await confirmDialog({
      title: `Delete “${remote}/${branch}” from the remote?`,
      description: `The branch “${branch}” is deleted on ${remote} for everyone. A local branch of the same name is kept.`,
      confirmLabel: 'Delete from remote',
      destructive: true,
    });
    if (ok) await git.deleteRemoteBranch(remote, branch);
  }

  // Double-click on a remote row: switch to the same-named local branch when it
  // exists, otherwise create it from the remote branch - `switch -c` with a
  // remote-tracking start point also sets it as upstream - and switch to it.
  function checkoutRemoteBranch(remote: string, branch: string): void {
    if (refs?.branches.some((b) => b.name === branch)) void git.checkout(branch);
    else void git.createBranch(branch, true, `${remote}/${branch}`);
  }

  // Remove a worktree (the main one is never offered). `git worktree remove`
  // refuses a dirty/locked tree without --force, so on that failure confirm and
  // retry forced. On success, revert any session backed by it to the project dir.
  async function deleteWorktree(w: {
    path: string;
    name: string;
    branch: string | null;
  }): Promise<void> {
    const ok = await confirmDialog({
      title: `Remove worktree “${w.name}”?`,
      description: `The worktree at ${w.path} is removed${
        w.branch ? `; its branch “${w.branch}” is kept` : ''
      }.`,
      confirmLabel: 'Remove worktree',
      destructive: true,
    });
    if (!ok) return;
    let r = await git.worktreeRemove(w.path, false);
    if (!r.ok && /(modified|untracked|--force|dirty|locked|not empty)/i.test(r.error ?? '')) {
      const force = await confirmDialog({
        title: 'Worktree has changes',
        description: 'It has uncommitted changes or is locked. Remove it anyway?',
        confirmLabel: 'Remove anyway',
        destructive: true,
      });
      if (!force) {
        git.clearError();
        return;
      }
      r = await git.worktreeRemove(w.path, true);
    }
    if (r.ok) {
      for (const s of sessionsRef.current) {
        if (s.worktreePath === w.path) {
          agentSessionsCollection.update(s.id, (draft) => {
            draft.worktreePath = null;
          });
        }
      }
    }
  }

  function actionButton(
    label: string,
    Icon: LucideIcon,
    onClick: () => void,
    opts: { badge?: number; disabled?: boolean; spinning?: boolean; active?: boolean } = {},
  ): ReactNode {
    return (
      <button
        key={label}
        type="button"
        title={label}
        disabled={actionsDisabled || opts.disabled}
        onClick={onClick}
        className={cn(
          'relative flex flex-1 flex-col items-center gap-1 rounded-md border py-[7px]',
          'transition-colors disabled:cursor-default disabled:opacity-50',
          opts.active
            ? 'border-primary/40 bg-primary/10 text-foreground'
            : 'border-border bg-muted text-foreground-muted hover:text-foreground',
        )}
      >
        <Icon className={cn('size-3.5', opts.spinning && 'animate-spin')} />
        <span className="font-mono text-[length:calc(9px*var(--ui-font-scale,1))] font-semibold tracking-[0.5px]">
          {label}
        </span>
        {opts.badge != null && opts.badge > 0 && (
          <span className="absolute right-1.5 top-1 rounded-full bg-primary px-1 py-px font-mono text-[length:calc(8px*var(--ui-font-scale,1))] font-bold leading-[10px] text-primary-foreground">
            {opts.badge}
          </span>
        )}
      </button>
    );
  }

  // One LOCAL branch row. `label` is the leaf segment (`x` for `feature/x`); the
  // branch name (`b.name`) still drives every action so the folder grouping is
  // purely visual. Depth indents it under its folder.
  function branchRow(b: BranchInfo, depth: number, label: string): ReactNode {
    const soloed = git.graphRef === b.name;
    const soloEye = soloed && (
      <Eye className="size-3 shrink-0 text-primary" aria-label="Soloed in graph" />
    );
    return b.current ? (
      <TreeRow
        key={b.name}
        icon={Check}
        iconClass="text-primary"
        name={label}
        nameClass="font-semibold text-foreground"
        depth={depth}
        meta={b.ahead > 0 ? `↑${b.ahead}` : b.behind > 0 ? `↓${b.behind}` : undefined}
        metaClass={b.ahead > 0 ? 'text-primary' : undefined}
        title={`${b.name} - click to reveal in the graph, drag onto a branch to merge`}
        onClick={() => void git.revealCommit(b.name)}
        onContextMenu={() => {
          menuBranchRef.current = b.name;
          menuLocalRef.current = true;
        }}
        trailing={soloEye}
        dragProps={branchDragProps(b.name)}
        dropping={dropBranch === b.name}
        active
      />
    ) : (
      <TreeRow
        key={b.name}
        icon={GitBranch}
        name={label}
        depth={depth}
        meta={b.behind > 0 ? `↓${b.behind}` : b.ahead > 0 ? `↑${b.ahead}` : undefined}
        title={`${b.name} - click to reveal in the graph, double-click to switch, drag onto a branch to merge`}
        onClick={() => void git.revealCommit(b.name)}
        onDoubleClick={() => git.checkout(b.name)}
        onContextMenu={() => {
          menuBranchRef.current = b.name;
          menuLocalRef.current = true;
        }}
        dragProps={branchDragProps(b.name)}
        dropping={dropBranch === b.name}
        trailing={
          <>
            {soloEye}
            <button
              type="button"
              aria-label={`Delete branch ${b.name}`}
              title="Delete branch"
              disabled={git.busy != null}
              onClick={(e) => {
                e.stopPropagation();
                void deleteBranch(b.name);
              }}
              className="hidden shrink-0 text-foreground-muted hover:text-destructive group-hover:block"
            >
              <Trash2 className="size-3" />
            </button>
          </>
        }
      />
    );
  }

  // Walk the folder tree: a leaf is a branch row, a folder is a collapsible
  // header whose children indent one level deeper.
  function localNode(node: BranchTreeNode<BranchInfo>, depth: number): ReactNode {
    if (node.kind === 'leaf') return branchRow(node.value, depth, node.segment);
    const open = isFolderOpen(node.path);
    return (
      <Fragment key={`folder:${node.path}`}>
        <TreeRow
          icon={open ? FolderOpen : Folder}
          name={node.segment}
          depth={depth}
          title={node.path}
          onClick={() => toggleFolder(node.path)}
        />
        {open && node.children.map((child) => localNode(child, depth + 1))}
      </Fragment>
    );
  }

  // Every section as a render function of its header's drag handle - the
  // dock renders them in the user's order (lib/git/dock-sections.ts).
  const sectionBlocks: Record<DockSectionId, (handle: SectionHandle) => ReactNode> = refs
    ? {
        local: (handle) => (
          <>
            <SectionHeader
              label="LOCAL"
              count={refs.branches.length}
              open={isOpen('local')}
              onToggle={() => toggle('local')}
              handle={handle}
            />
            {isOpen('local') && localTree.map((node) => localNode(node, 0))}
            {isOpen('local') &&
              localBranches.hidden > 0 &&
              showAllRow('local', localBranches.hidden)}
          </>
        ),
        remote: (handle) => (
          <>
            <SectionHeader
              label="REMOTE"
              count={refs.remotes.reduce((sum, r) => sum + r.branches.length, 0)}
              open={isOpen('remote')}
              onToggle={() => toggle('remote')}
              handle={handle}
            />
            {isOpen('remote') &&
              refs.remotes.map((remote) => {
                const list = capped(
                  `remote:${remote.name}`,
                  remote.branches.filter((b) => matches(b) || matches(`${remote.name}/${b}`)),
                );
                return (
                  <div key={remote.name}>
                    <TreeRow icon={Cloud} name={remote.name} />
                    {list.shown.map((b) => (
                      <TreeRow
                        key={b}
                        icon={GitBranch}
                        name={b}
                        depth={1}
                        title={`${remote.name}/${b} - click to reveal in the graph, double-click to check out, drag onto a local branch to merge, right-click for more`}
                        dragProps={remoteDragProps(`${remote.name}/${b}`)}
                        onClick={() => void git.revealCommit(`${remote.name}/${b}`)}
                        onDoubleClick={() => checkoutRemoteBranch(remote.name, b)}
                        onContextMenu={() => {
                          menuBranchRef.current = `${remote.name}/${b}`;
                          menuRemoteRef.current = { remote: remote.name, branch: b };
                        }}
                        trailing={
                          <button
                            type="button"
                            aria-label={`Delete ${remote.name}/${b} from the remote`}
                            title="Delete from remote"
                            disabled={git.busy != null}
                            onClick={(e) => {
                              e.stopPropagation();
                              void deleteRemoteBranch(remote.name, b);
                            }}
                            className="hidden shrink-0 text-foreground-muted hover:text-destructive group-hover:block"
                          >
                            <Trash2 className="size-3" />
                          </button>
                        }
                      />
                    ))}
                    {list.hidden > 0 && showAllRow(`remote:${remote.name}`, list.hidden, 1)}
                  </div>
                );
              })}
          </>
        ),
        worktrees: (handle) => (
          <>
            <SectionHeader
              label="WORKTREES"
              count={refs.worktrees.length}
              open={isOpen('worktrees')}
              onToggle={() => toggle('worktrees')}
              handle={handle}
            />
            {isOpen('worktrees') &&
              refs.worktrees
                .filter((w) => matches(w.name) || matches(w.branch ?? ''))
                .map((w) => {
                  // The first entry is the main worktree - git won't remove it.
                  const isMain = w.path === refs.worktrees[0]?.path;
                  const isShown = w.path === shownWorktree;
                  // Same two verbs as the branch rows above: a click
                  // reveals, a double-click acts. `w.branch` in a const
                  // so its null-check narrows into the closure - a
                  // detached checkout names no branch, and asking git to
                  // locate `null` would raise a bogus error.
                  const branch = w.branch;
                  const hints = [
                    branch ? 'click to reveal in the graph' : null,
                    isShown ? null : 'double-click to show this checkout',
                  ].filter(Boolean);
                  return (
                    <TreeRow
                      key={w.path}
                      icon={FolderGit2}
                      // "You are looking at this one": marked like the
                      // current branch above it (primary icon + solid
                      // name), so the list says which checkout every
                      // other panel in the tool is reporting on.
                      iconClass={isShown ? 'text-primary' : undefined}
                      name={w.name}
                      nameClass={isShown ? 'font-semibold text-foreground' : undefined}
                      meta={w.branch ?? 'detached'}
                      title={`${w.path}${isShown ? ' - shown in Changes' : ''}${
                        hints.length ? ` - ${hints.join(', ')}` : ''
                      }`}
                      onClick={branch ? () => void git.revealCommit(branch) : undefined}
                      onDoubleClick={isShown ? undefined : () => git.setWorktree(w.path)}
                      trailing={
                        // The main checkout git refuses to remove, and
                        // the one being shown would pull the ground out
                        // from under the tool (git runs the removal from
                        // it) - switch away first.
                        isMain || isShown ? undefined : (
                          <button
                            type="button"
                            aria-label={`Remove worktree ${w.name}`}
                            title="Remove worktree"
                            disabled={git.busy != null}
                            onClick={(e) => {
                              e.stopPropagation();
                              void deleteWorktree(w);
                            }}
                            className="hidden shrink-0 text-foreground-muted hover:text-destructive group-hover:block"
                          >
                            <Trash2 className="size-3" />
                          </button>
                        )
                      }
                    />
                  );
                })}
          </>
        ),
        mrs: (handle) => (
          <>
            <MergeRequestsSection
              open={isOpen('mrs')}
              onToggle={() => toggle('mrs')}
              handle={handle}
              query={query}
            />
          </>
        ),
        tasks: (handle) => (
          <>
            <TasksSection
              open={isOpen('tasks')}
              onToggle={() => toggle('tasks')}
              handle={handle}
              query={query}
            />
          </>
        ),
        stashes: (handle) => (
          <>
            <SectionHeader
              label="STASHES"
              count={refs.stashes.length}
              open={isOpen('stashes')}
              onToggle={() => toggle('stashes')}
              handle={handle}
            />
            {isOpen('stashes') &&
              refs.stashes
                .filter((s) => matches(s.message))
                .map((s) => (
                  <TreeRow
                    key={s.index}
                    icon={Archive}
                    iconClass="text-stash"
                    name={s.message}
                    meta={`{${s.index}}`}
                    title={`${s.message} - click to show the stash in the graph, right-click to apply, pop or drop`}
                    onContextMenu={() => {
                      menuStashRef.current = s.index;
                    }}
                    // The stash sha sits outside the log scope - scroll
                    // via its parent commit, then select the stash row.
                    onClick={
                      s.parents.length > 0
                        ? () => void git.revealCommit(s.parents[0], s.sha)
                        : undefined
                    }
                  />
                ))}
          </>
        ),
        tags: (handle) => (
          <>
            <SectionHeader
              label="TAGS"
              count={refs.tags.length}
              open={isOpen('tags')}
              onToggle={() => toggle('tags')}
              handle={handle}
            />
            {isOpen('tags') &&
              tagList.shown.map((t) => (
                <TreeRow
                  key={t}
                  icon={Tag}
                  name={t}
                  title={`${t} - click to show its commit in the graph, right-click to push or delete`}
                  onClick={() => void git.revealCommit(t)}
                  onContextMenu={() => {
                    menuTagRef.current = t;
                  }}
                  // A pushed tag carries a trailing cloud;
                  // the row without one is the
                  // one that still needs pushing.
                  trailing={
                    tagOnRemote(git.remoteTags, t) ? (
                      <Cloud
                        aria-label={`On ${git.tagRemote ?? 'the remote'}`}
                        className="size-3 shrink-0 text-foreground-subtle"
                      />
                    ) : undefined
                  }
                />
              ))}
            {isOpen('tags') && tagList.hidden > 0 && showAllRow('tags', tagList.hidden)}
          </>
        ),
      }
    : ({} as Record<DockSectionId, (handle: SectionHandle) => ReactNode>);

  return (
    // 11px scaled by the app font as the base for em-relative rows - the dock
    // is app-font chrome (no diff body here).
    <div className="flex min-h-0 flex-1 flex-col bg-surface text-[length:calc(11px*var(--ui-font-scale,1))]">
      {/* Head */}
      <div className="flex shrink-0 items-center justify-between border-b border-border px-3 py-2.5">
        <div className="flex items-center gap-2">
          <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground-subtle">
            CHANGES
          </span>
          {/* Always laid out, hidden at zero: the pill is taller than the label,
              so mounting it only with changes made the whole head jump. */}
          <span
            aria-hidden={changedCount === 0}
            className={cn(
              'rounded-full border border-border bg-muted px-[7px] py-px font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-foreground-muted',
              changedCount === 0 && 'invisible',
            )}
          >
            {changedCount}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <CloneRepoHeaderButton />
          <button
            type="button"
            aria-label="Fetch"
            title="Fetch from all remotes"
            disabled={actionsDisabled}
            onClick={() => git.fetchRemote()}
            className="text-foreground-muted transition-colors hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={cn('size-3', git.busy === 'fetch' && 'animate-spin')} />
          </button>
          <button
            type="button"
            aria-label="New branch"
            title="New branch"
            disabled={actionsDisabled}
            onClick={() => {
              setBranchFrom(null); // header button = branch from HEAD
              setNewBranchOpen(true);
            }}
            className="text-foreground-muted transition-colors hover:text-foreground disabled:opacity-50"
          >
            <GitBranchPlus className="size-3" />
          </button>
        </div>
      </div>

      <RepoPicker tool={GIT_REPO_TOOL} />

      {git.error && (
        <div className="flex shrink-0 items-start gap-2 border-b border-border bg-destructive/10 px-3 py-1.5">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <p className="break-words font-mono text-[length:calc(10px*var(--ui-font-scale,1))] leading-snug text-destructive">
              {git.error}
            </p>
            {AUTH_ERROR_RE.test(git.error) && (
              <p className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] leading-snug text-foreground-muted">
                Tip: connect GitHub or GitLab under Settings → Changes to authenticate git.
              </p>
            )}
          </div>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={git.clearError}
            className="mt-px shrink-0 text-destructive/70 hover:text-destructive"
          >
            <X className="size-3" />
          </button>
        </div>
      )}

      {git.cwd == null ? (
        <PanelMessage>This session has no project folder.</PanelMessage>
      ) : status != null && !status.repo ? (
        <PanelMessage>This project folder isn’t a git repository.</PanelMessage>
      ) : (
        <>
          {/* Sync / stash actions */}
          <div className="flex shrink-0 gap-1.5 px-3 py-2.5">
            {actionButton('PUSH', ArrowUpToLine, () => git.push(), {
              badge: status?.ahead ?? 0,
              spinning: git.busy === 'push',
              active: git.pushPrompt != null,
            })}
            {actionButton('PULL', ArrowDownToLine, () => git.pull(), {
              badge: status?.behind ?? 0,
              spinning: git.busy === 'pull',
            })}
            {actionButton('STASH', Archive, () => setStashOpen(true), {
              disabled: changedCount === 0,
              spinning: git.busy === 'stash',
            })}
            {actionButton('POP', PackageOpen, () => git.stashPop(), {
              disabled: stashCount === 0,
              spinning: git.busy === 'pop',
            })}
          </div>

          {/* Ref filter */}
          <div className="shrink-0 px-3 pb-2 pt-0.5">
            <div className="flex items-center gap-1.5 rounded-md border border-border bg-input px-[9px] py-[5px]">
              <Search className="size-3 shrink-0 text-foreground-muted" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter refs…"
                spellCheck={false}
                className="w-full bg-transparent font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground outline-none placeholder:text-foreground-muted"
              />
            </div>
          </div>

          {/* Ref tree (one shared context menu, armed only by branch rows) */}
          <ContextMenu>
            <ContextMenuTrigger asChild onContextMenu={onTreeContextMenu}>
              <div ref={treeScroll} className="min-h-0 flex-1 overflow-y-auto pb-2">
                {refs == null ? (
                  <p className="px-3 py-2 font-mono text-[length:calc(1em_-_1px)] text-foreground-subtle">
                    Loading repository…
                  </p>
                ) : (
                  <DndContext
                    sensors={sectionSort.sensors}
                    collisionDetection={closestCenter}
                    modifiers={[verticalOnly]}
                    {...sectionSort.handlers}
                  >
                    <SortableContext items={sectionOrder} strategy={verticalListSortingStrategy}>
                      {sectionOrder.map((id) => (
                        <Sortable key={id} id={id}>
                          {(item) => (
                            <div
                              ref={item.ref as Ref<HTMLDivElement>}
                              style={item.style}
                              data-dock-section={id}
                              className={cn(item.isDragging && 'opacity-30')}
                            >
                              {sectionBlocks[id]({
                                ...item.handleProps,
                                // A drag ends with a click on the header - it
                                // must not toggle the section.
                                onClickCapture: (e: MouseEvent) => {
                                  if (!sectionSort.consumeDragClick()) return;
                                  e.preventDefault();
                                  e.stopPropagation();
                                },
                              })}
                            </div>
                          )}
                        </Sortable>
                      ))}
                    </SortableContext>
                    {createPortal(
                      <DragOverlay>
                        {sectionSort.activeId && (
                          <div className="flex items-center gap-1.5 rounded-md border border-border-strong bg-surface-elevated px-3 py-1.5 shadow-xl">
                            <GripVertical className="size-3 text-foreground-muted" />
                            <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground">
                              {SECTION_LABELS[sectionSort.activeId as DockSectionId]}
                            </span>
                          </div>
                        )}
                      </DragOverlay>,
                      document.body,
                    )}
                  </DndContext>
                )}
              </div>
            </ContextMenuTrigger>
            <ContextMenuContent>
              {menuTarget?.kind === 'stash' ? (
                menuStash ? (
                  <StashMenuItems stash={menuStash} />
                ) : null
              ) : menuTarget?.kind === 'tag' ? (
                <TagMenuItems name={menuTarget.name} />
              ) : (
                <>
                  <ContextMenuItem
                    disabled={git.busy != null}
                    // Deferred so the menu releases its body pointer-events lock
                    // before the modal dialog mounts - opening it in the same
                    // flush strands the lock and the whole window stops taking
                    // clicks (same fix as the commit panel's discard items).
                    onSelect={() => setTimeout(() => setNewBranchOpen(true), 0)}
                  >
                    <GitBranchPlus />
                    New branch from here…
                  </ContextMenuItem>
                  <ContextMenuItem
                    disabled={git.busy != null}
                    onSelect={() => setTimeout(() => setNewTagOpen(true), 0)}
                  >
                    <Tag />
                    New tag from here…
                  </ContextMenuItem>
                  {menuBranchInfo && (
                    <>
                      <ContextMenuSeparator />
                      <ContextMenuItem
                        disabled={git.busy != null}
                        onSelect={() => setTimeout(() => setRenameOpen(true), 0)}
                      >
                        <Pencil />
                        Rename…
                      </ContextMenuItem>
                      <ContextMenuItem
                        disabled={git.busy != null}
                        onSelect={() => setTimeout(() => setUpstreamOpen(true), 0)}
                      >
                        <Cloud />
                        Set upstream…
                      </ContextMenuItem>
                      {newMrUrl && (
                        <>
                          <ContextMenuSeparator />
                          <ContextMenuItem
                            onSelect={() => {
                              const name = menuBranchInfo?.name ?? null;
                              setTimeout(() => setCreateFor(name), 0);
                            }}
                          >
                            <GitPullRequestCreateArrow />
                            {providerWords(mergeRequests?.context?.provider ?? null).newItem}
                          </ContextMenuItem>
                        </>
                      )}
                    </>
                  )}
                  {menuTarget?.kind === 'branch' && menuTarget.remote && (
                    <>
                      <ContextMenuSeparator />
                      <ContextMenuItem
                        variant="destructive"
                        disabled={git.busy != null}
                        onSelect={() => {
                          const target = menuTarget.remote;
                          if (!target) return;
                          setTimeout(
                            () => void deleteRemoteBranch(target.remote, target.branch),
                            0,
                          );
                        }}
                      >
                        <Trash2 />
                        Delete from remote…
                      </ContextMenuItem>
                    </>
                  )}
                </>
              )}
            </ContextMenuContent>
          </ContextMenu>
        </>
      )}

      <NewBranchDialog
        open={newBranchOpen}
        onOpenChange={setNewBranchOpen}
        from={branchFrom ? { label: branchFrom } : null}
        onCreate={(name, switchTo) =>
          void git.createBranch(name, switchTo, branchFrom ?? undefined)
        }
      />
      <StashDialog
        open={stashOpen}
        onOpenChange={setStashOpen}
        branch={status?.repo && !status.detached ? status.branch : null}
        changed={changedCount}
        onStash={(opts) => void git.stashPush(opts)}
      />
      {menuBranchInfo && (
        <>
          <RenameBranchDialog
            open={renameOpen}
            onOpenChange={setRenameOpen}
            branch={menuBranchInfo.name}
            existing={refs?.branches.map((b) => b.name) ?? []}
            onRemote={menuBranchInfo.upstream}
            onRename={(to) => void git.renameBranch(menuBranchInfo.name, to)}
          />
          <SetUpstreamDialog
            open={upstreamOpen}
            onOpenChange={setUpstreamOpen}
            branch={menuBranchInfo.name}
            current={menuBranchInfo.upstream}
            remoteBranches={
              refs?.remotes.flatMap((r) => r.branches.map((b) => `${r.name}/${b}`)) ?? []
            }
            onSet={(upstream) => void git.setUpstream(menuBranchInfo.name, upstream)}
          />
        </>
      )}
      {createFor && (
        <CreateRequestDialog
          open
          onOpenChange={(next) => !next && setCreateFor(null)}
          head={createFor}
        />
      )}
      <NewTagDialog
        open={newTagOpen}
        onOpenChange={setNewTagOpen}
        at={branchFrom ? { label: branchFrom } : null}
        existing={refs?.tags ?? []}
        pushRemote={git.tagRemote}
        onCreate={(name, message, push) =>
          void git.createTag(name, message, branchFrom ?? undefined, push)
        }
      />
    </div>
  );
}
