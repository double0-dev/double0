import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { eq, useLiveQuery } from '@tanstack/react-db';
import { agentSessionsCollection } from '@renderer/lib/collections';
import {
  taskBoardsCollection,
  taskColumnsCollection,
  taskImagesCollection,
  taskTagLinksCollection,
  taskTagsCollection,
  tasksCollection,
  type Task,
  type TaskImage,
} from '../db/collections';
import { refOfStored } from './images';
import { TasksContext, type NewTaskSeed, type TaskSource, type TasksContextValue } from './context';
import { appendOrder, prependOrder, sortByOrder } from './order';
import { countByColumn, taskMatches } from './search';
import { decodeSourceMap, encodeSourceMap, TASKS_SOURCE_KEY } from './source-memory';
import { usePersistedState } from '@renderer/lib/use-persisted-state';
import { launchSession } from '@renderer/lib/session/launch-session';
import { getDefaultTaskAgent, plainCommand, taskLaunchLine } from './settings';
import { LOCAL_OWNER } from '@renderer/lib/local-user';
import { ms } from '@renderer/lib/format';
import { confirmDialog } from '@renderer/components/ui/confirm-dialog';
import { confirmAgentCardStart } from './agent-card';
import { TaskDetailsDialog } from './task-details-dialog';
// The default board's seed, the board pick and the ticket number are shared
// with main's `d0 tasks`, so a
// board an agent created reads exactly like one this provider seeds.
import { defaultBoardSeed, nextTaskNumber, pickDefaultBoard } from '../../main/tasks/board-model';

/**
 * Data provider for the Tasks tool window: scopes the task collections to the
 * active project's default board, lazily seeds that board on first open, holds
 * the dock filters, and exposes every board mutation (all local TanStack DB
 * writes). Also hosts the task-details dialog so any card / menu / toolbar
 * button can open it.
 */
export function TasksProvider({
  projectId,
  projectPath,
  open,
  onClose,
  children,
}: {
  projectId: string | null;
  projectPath: string | null;
  /** The overlay's open state - gates the lazy board seeding. */
  open: boolean;
  /** Close the Tasks overlay - opening a session must reveal its terminals
   * (the overlay is shared across sessions, so it would otherwise stay up
   * and cover the session just navigated to). */
  onClose: () => void;
  children: ReactNode;
}) {
  const navigate = useNavigate();

  const { data: allBoards, isReady: boardsReady } = useLiveQuery((q) =>
    q.from({ board: taskBoardsCollection }).where(({ board }) => eq(board.ownerId, LOCAL_OWNER)),
  );
  const { data: allColumns } = useLiveQuery((q) =>
    q
      .from({ column: taskColumnsCollection })
      .where(({ column }) => eq(column.ownerId, LOCAL_OWNER)),
  );
  const { data: allTasks } = useLiveQuery((q) =>
    q.from({ task: tasksCollection }).where(({ task }) => eq(task.ownerId, LOCAL_OWNER)),
  );
  const { data: allTags } = useLiveQuery((q) =>
    q.from({ tag: taskTagsCollection }).where(({ tag }) => eq(tag.ownerId, LOCAL_OWNER)),
  );
  const { data: allTagLinks } = useLiveQuery((q) =>
    q.from({ link: taskTagLinksCollection }).where(({ link }) => eq(link.ownerId, LOCAL_OWNER)),
  );
  const { data: allImages } = useLiveQuery((q) =>
    q.from({ image: taskImagesCollection }).where(({ image }) => eq(image.ownerId, LOCAL_OWNER)),
  );
  const { data: allSessions } = useLiveQuery((q) =>
    q
      .from({ session: agentSessionsCollection })
      .where(({ session }) => eq(session.ownerId, LOCAL_OWNER)),
  );

  // The project's default board: v1 shows one per project (the schema allows
  // more later) - if a race ever seeded two (two windows, or a window and an
  // agent's `d0 tasks add`), every side picks the same one.
  const board = useMemo(() => {
    if (!projectId) return null;
    return pickDefaultBoard(allBoards.filter((b) => b.projectId === projectId));
  }, [allBoards, projectId]);

  // Lazy seed: the first time the overlay opens on a project with no board,
  // create "Board" + the default columns. The ref guards StrictMode's double
  // effect (the live query can't reflect the insert until the next render).
  const seededProjects = useRef(new Set<string>());
  useEffect(() => {
    if (!open || !projectId || !boardsReady) return;
    if (allBoards.some((b) => b.projectId === projectId)) return;
    if (seededProjects.current.has(projectId)) return;
    seededProjects.current.add(projectId);
    const now = new Date();
    const seed = defaultBoardSeed({ projectId, newId: () => crypto.randomUUID() });
    taskBoardsCollection.insert({
      ...seed.board,
      ownerId: LOCAL_OWNER,
      createdAt: now,
      updatedAt: now,
    });
    for (const column of seed.columns)
      taskColumnsCollection.insert({
        ...column,
        ownerId: LOCAL_OWNER,
        createdAt: now,
        updatedAt: now,
      });
  }, [open, projectId, boardsReady, allBoards]);

  const columns = useMemo(
    () => sortByOrder(allColumns.filter((c) => c.boardId === board?.id)),
    [allColumns, board],
  );

  const boardTasks = useMemo(
    () => allTasks.filter((t) => t.boardId === board?.id),
    [allTasks, board],
  );
  // A live column id set: a task whose column is gone (set-null backstop)
  // counts as archived rather than silently disappearing.
  const columnIds = useMemo(() => new Set(columns.map((c) => c.id)), [columns]);
  const activeTasks = useMemo(
    () =>
      boardTasks.filter((t) => !t.archivedAt && t.columnId != null && columnIds.has(t.columnId)),
    [boardTasks, columnIds],
  );
  const archivedCount = boardTasks.length - activeTasks.length;
  // The archived popover's list - everything not active, most recent first.
  // Tasks that only lost their column (set-null backstop) have no archivedAt;
  // their updatedAt stands in for the ordering.
  const archivedTasks = useMemo(() => {
    const activeIds = new Set(activeTasks.map((t) => t.id));
    return boardTasks
      .filter((t) => !activeIds.has(t.id))
      .sort((a, b) => ms(b.archivedAt ?? b.updatedAt) - ms(a.archivedAt ?? a.updatedAt));
  }, [boardTasks, activeTasks]);

  const tags = useMemo(
    () =>
      [...allTags]
        .filter((t) => t.projectId === projectId)
        .sort((a, b) => ms(a.createdAt) - ms(b.createdAt)),
    [allTags, projectId],
  );
  // A task's tags come via the links table - keep per-task ids in tag-list
  // order so cards render pills consistently no matter the assignment order.
  const tagIdsByTask = useMemo(() => {
    const tagOrder = new Map(tags.map((t, i) => [t.id, i] as const));
    const map = new Map<string, string[]>();
    for (const link of allTagLinks) {
      if (!tagOrder.has(link.tagId)) continue;
      const list = map.get(link.taskId) ?? [];
      list.push(link.tagId);
      map.set(link.taskId, list);
    }
    for (const [taskId, list] of map) {
      map.set(
        taskId,
        list.sort((a, b) => tagOrder.get(a)! - tagOrder.get(b)!),
      );
    }
    return map;
  }, [allTagLinks, tags]);

  const tagCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of activeTasks) {
      for (const tagId of tagIdsByTask.get(t.id) ?? []) {
        counts.set(tagId, (counts.get(tagId) ?? 0) + 1);
      }
    }
    return counts;
  }, [activeTasks, tagIdsByTask]);

  // A task's attached images, in strip order. Feeds both the dialog's strip and
  // the card's image count - one query rather than one per card.
  const imagesByTask = useMemo(() => {
    const map = new Map<string, TaskImage[]>();
    for (const image of allImages) {
      const list = map.get(image.taskId);
      if (list) list.push(image);
      else map.set(image.taskId, [image]);
    }
    for (const [taskId, list] of map) map.set(taskId, sortByOrder(list));
    return map;
  }, [allImages]);

  const sessionsById = useMemo(
    () => new Map(allSessions.map((s) => [s.id, s] as const)),
    [allSessions],
  );

  // Persisted per project (see source-memory.ts): the provider lives inside a
  // per-session WorkspaceView, so plain state reset the board to 'local' every
  // time a session switch or hidden-view eviction remounted it.
  const [source, setSource] = usePersistedState<TaskSource>(
    TASKS_SOURCE_KEY,
    (raw) => (projectId ? decodeSourceMap(raw)[projectId] : undefined) ?? 'local',
    (value) => {
      // Merge into the shared map - other projects' choices stay put. Read at
      // write time: another project's provider may have written since mount.
      let raw: string | null = null;
      try {
        raw = localStorage.getItem(TASKS_SOURCE_KEY);
      } catch {
        // Unreadable storage - re-encode just this project's choice.
      }
      const map = decodeSourceMap(raw);
      if (projectId) map[projectId] = value;
      return encodeSourceMap(map);
    },
  );
  const [query, setQuery] = useState('');
  // Switching source drops the search: a query typed against the local board
  // means nothing on the Jira one, and a stale one would silently hide cards.
  const selectSource = useCallback(
    (next: TaskSource) => {
      if (next !== source) setQuery('');
      setSource(next);
    },
    [source, setSource],
  );
  const [tagFilter, setTagFilter] = useState<string | null>(null);

  const tagNamesById = useMemo(() => new Map(tags.map((t) => [t.id, t.name] as const)), [tags]);
  const matchesQuery = useCallback(
    (t: Task): boolean =>
      taskMatches(
        t,
        query,
        (tagIdsByTask.get(t.id) ?? []).map((id) => tagNamesById.get(id) ?? ''),
      ),
    [query, tagIdsByTask, tagNamesById],
  );
  const hasTag = useCallback(
    (t: Task): boolean => !tagFilter || (tagIdsByTask.get(t.id) ?? []).includes(tagFilter),
    [tagFilter, tagIdsByTask],
  );
  // The tag filter scopes the board; the text query narrows it further, and
  // the column heads read "n of <tag-scoped total>" while it does.
  const taggedTasks = useMemo(() => activeTasks.filter(hasTag), [activeTasks, hasTag]);
  const filteredTasks = useMemo(
    () => taggedTasks.filter(matchesQuery),
    [taggedTasks, matchesQuery],
  );
  const columnTotals = useMemo(() => countByColumn(taggedTasks), [taggedTasks]);
  // Archived tasks never sit on the board, so a search lists the matching
  // ones in a column of their own (with Restore) - otherwise they'd be the
  // one place a search can't reach.
  const archivedMatches = useMemo(
    () => (query.trim() ? archivedTasks.filter((t) => hasTag(t) && matchesQuery(t)) : []),
    [archivedTasks, hasTag, matchesQuery, query],
  );

  const tasksByColumn = useMemo(() => {
    const map = new Map<string, Task[]>();
    for (const c of columns) map.set(c.id, []);
    for (const t of filteredTasks) map.get(t.columnId!)?.push(t);
    for (const [id, list] of map) map.set(id, sortByOrder(list));
    return map;
  }, [columns, filteredTasks]);

  // The details dialog: an existing task to edit, or a seed to create with.
  const [dialogTarget, setDialogTarget] = useState<Task | NewTaskSeed | null>(null);
  const openTask = useCallback((target: Task | NewTaskSeed) => setDialogTarget(target), []);

  // One tag→task assignment row (links are unique per pair; callers pre-check).
  const insertTagLink = useCallback((taskId: string, tagId: string) => {
    const now = new Date();
    taskTagLinksCollection.insert({
      id: crypto.randomUUID(),
      taskId,
      tagId,
      ownerId: LOCAL_OWNER,
      createdAt: now,
      updatedAt: now,
    });
  }, []);

  const addTask = useCallback<TasksContextValue['addTask']>(
    (input) => {
      if (!board) return null;
      const columnId = input.columnId ?? columns[0]?.id;
      if (!columnId) return null;
      const now = new Date();
      const taskId = crypto.randomUUID();
      tasksCollection.insert({
        id: taskId,
        boardId: board.id,
        columnId,
        // Ticket number: max+1 across the whole board (archived included) so
        // numbers stay unique even after cards leave the board. Main numbers
        // an agent's card by the same rule; numbers have no unique
        // constraint, so a card added here in the instant an agent's lands
        // can share its number.
        number: nextTaskNumber(boardTasks),
        title: input.title.trim(),
        description: input.description,
        path: input.path ?? null,
        // Off by default: a new card runs in its working folder (decided
        // 2026-09-29); the details dialog opts into a worktree or a branch.
        worktree: input.worktree ?? false,
        branch: input.branch ?? false,
        sessionId: null,
        sortOrder: appendOrder(boardTasks.filter((t) => t.columnId === columnId)),
        archivedAt: null,
        addedBy: null,
        ownerId: LOCAL_OWNER,
        createdAt: now,
        updatedAt: now,
      });
      for (const tagId of new Set(input.tagIds)) insertTagLink(taskId, tagId);
      // Returned so the dialog can attach its pending images to the fresh row.
      return taskId;
    },
    [board, columns, boardTasks, insertTagLink],
  );

  const updateTask = useCallback<TasksContextValue['updateTask']>((id, patch) => {
    tasksCollection.update(id, (draft) => {
      // An edit in the app is the user's: an agent's card becomes theirs.
      //
      if (draft.addedBy != null) draft.addedBy = null;
      if (patch.title !== undefined) draft.title = patch.title.trim();
      if (patch.description !== undefined) draft.description = patch.description;
      if (patch.path !== undefined) draft.path = patch.path;
      if (patch.worktree !== undefined) draft.worktree = patch.worktree;
      if (patch.branch !== undefined) draft.branch = patch.branch;
    });
  }, []);

  // Archiving keeps columnId so unarchive can restore the card to the column
  // it left (the column-delete flow nulls it explicitly - that column is gone).
  const archiveTask = useCallback((id: string) => {
    tasksCollection.update(id, (draft) => {
      draft.archivedAt = new Date();
    });
  }, []);

  const unarchiveTask = useCallback(
    (id: string) => {
      const task = boardTasks.find((t) => t.id === id);
      if (!task) return;
      // Original column when it still exists, otherwise the first column.
      const target =
        task.columnId && columnIds.has(task.columnId) ? task.columnId : (columns[0]?.id ?? null);
      if (!target) return;
      const targetTasks = activeTasks.filter((t) => t.columnId === target);
      tasksCollection.update(id, (draft) => {
        draft.archivedAt = null;
        draft.columnId = target;
        draft.sortOrder = appendOrder(targetTasks);
      });
    },
    [boardTasks, columnIds, columns, activeTasks],
  );

  const deleteTask = useCallback((id: string) => {
    tasksCollection.delete(id);
  }, []);

  const moveTask = useCallback<TasksContextValue['moveTask']>(
    (id, columnId, sortOrder) => {
      const task = boardTasks.find((t) => t.id === id);
      tasksCollection.update(id, (draft) => {
        draft.columnId = columnId;
        draft.sortOrder = sortOrder;
      });
      // Landing in Done archives the linked session
      // - same status flag the one-week idle sweep sets;
      // terminals keep running, the observer never revives an archived
      // session. Only on an actual column CHANGE, so reordering within Done
      // can't re-archive a session the user brought back.
      if (!task || task.columnId === columnId || !task.sessionId) return;
      const target = columns.find((c) => c.id === columnId);
      if (!target || !/done/i.test(target.name)) return;
      const session = sessionsById.get(task.sessionId);
      if (!session || session.status === 'archived') return;
      agentSessionsCollection.update(session.id, (draft) => {
        draft.status = 'archived';
      });
    },
    [boardTasks, columns, sessionsById],
  );

  const addColumn = useCallback<TasksContextValue['addColumn']>(
    (name, color) => {
      if (!board) return;
      const trimmed = name.trim();
      if (!trimmed) return;
      const now = new Date();
      taskColumnsCollection.insert({
        id: crypto.randomUUID(),
        boardId: board.id,
        name: trimmed,
        color,
        sortOrder: appendOrder(columns),
        ownerId: LOCAL_OWNER,
        createdAt: now,
        updatedAt: now,
      });
    },
    [board, columns],
  );

  const deleteColumn = useCallback<TasksContextValue['deleteColumn']>(
    async (id) => {
      const column = columns.find((c) => c.id === id);
      if (!column) return;
      const inColumn = boardTasks.filter((t) => t.columnId === id && !t.archivedAt);
      if (inColumn.length > 0) {
        const ok = await confirmDialog({
          title: `Delete “${column.name}” column?`,
          description: `This column contains ${inColumn.length} ${inColumn.length === 1 ? 'task' : 'tasks'}. ${inColumn.length === 1 ? 'It' : 'They'} will be moved to Archived before the column is removed.`,
          confirmLabel: 'Delete column',
          destructive: true,
        });
        if (!ok) return;
        const now = new Date();
        for (const t of inColumn) {
          tasksCollection.update(t.id, (draft) => {
            draft.archivedAt = now;
            draft.columnId = null;
          });
        }
      }
      taskColumnsCollection.delete(id);
    },
    [columns, boardTasks],
  );

  const reorderColumn = useCallback<TasksContextValue['reorderColumn']>((id, sortOrder) => {
    taskColumnsCollection.update(id, (draft) => {
      draft.sortOrder = sortOrder;
    });
  }, []);

  const addTag = useCallback<TasksContextValue['addTag']>(
    (name, color) => {
      if (!projectId) return null;
      const trimmed = name.trim();
      if (!trimmed) return null;
      const now = new Date();
      const tag = {
        id: crypto.randomUUID(),
        projectId,
        name: trimmed,
        color,
        ownerId: LOCAL_OWNER,
        createdAt: now,
        updatedAt: now,
      };
      taskTagsCollection.insert(tag);
      return tag;
    },
    [projectId],
  );

  const deleteTag = useCallback<TasksContextValue['deleteTag']>(
    async (id) => {
      const tag = tags.find((t) => t.id === id);
      if (!tag) return;
      const tagLinks = allTagLinks.filter((l) => l.tagId === id);
      if (tagLinks.length > 0) {
        const ok = await confirmDialog({
          title: `Delete “${tag.name}” tag?`,
          description: `${tagLinks.length} ${tagLinks.length === 1 ? 'task still has' : 'tasks still have'} this tag - it will be removed from ${tagLinks.length === 1 ? 'it' : 'them'}.`,
          confirmLabel: 'Delete tag',
          destructive: true,
        });
        if (!ok) return;
        // Optimistic: the DB cascade would take these anyway (and db/ipc.ts
        // replays it), but removing them locally keeps every window's pills in
        // step with the tag row's disappearance.
        for (const link of tagLinks) taskTagLinksCollection.delete(link.id);
      }
      taskTagsCollection.delete(id);
      setTagFilter((current) => (current === id ? null : current));
    },
    [tags, allTagLinks],
  );

  const toggleTaskTag = useCallback<TasksContextValue['toggleTaskTag']>(
    (taskId, tagId) => {
      const existing = allTagLinks.find((l) => l.taskId === taskId && l.tagId === tagId);
      if (existing) taskTagLinksCollection.delete(existing.id);
      else insertTagLink(taskId, tagId);
    },
    [allTagLinks, insertTagLink],
  );

  const setTaskTags = useCallback<TasksContextValue['setTaskTags']>(
    (taskId, tagIds) => {
      const next = new Set(tagIds);
      for (const link of allTagLinks) {
        if (link.taskId === taskId && !next.has(link.tagId)) {
          taskTagLinksCollection.delete(link.id);
        }
      }
      const current = new Set(allTagLinks.filter((l) => l.taskId === taskId).map((l) => l.tagId));
      for (const tagId of next) if (!current.has(tagId)) insertTagLink(taskId, tagId);
    },
    [allTagLinks, insertTagLink],
  );

  const createSessionFromTask = useCallback<TasksContextValue['createSessionFromTask']>(
    async (task, images) => {
      if (!projectId) return;
      // A card an agent added (`d0 tasks add`) becomes the next agent's
      // prompt here: show its text first, as the Commands dock does before
      // the first run of an agent's command. The live row
      // decides - the details dialog's Save already made it the user's.
      const live = tasksCollection.get(task.id) ?? task;
      if (live.addedBy) {
        if (!(await confirmAgentCardStart(live))) return;
        tasksCollection.update(task.id, (draft) => {
          draft.addedBy = null;
        });
      }
      // The card decides whether its session gets an isolated worktree + branch
      // (the details dialog's tick, design `Label/Tasks · Worktree option`).
      // With it off there is nothing to probe and nothing to warn about - the
      // agent runs in the working folder, which is what the user asked for.
      //
      // With it on (or, without it, the card's new-branch tick), the task's
      // WORKING FOLDER still has to sit in a git repo - otherwise
      // `git worktree add` / `git switch -c` fails ("not a git repository")
      // and nothing launches. Probing the folder rather than the project is the
      // whole point of the setting: a project can be a folder of independent
      // checkouts, where the project folder itself is no repo but each
      // sub-folder is. When it isn't one, ask before running the session
      // plainly in that folder.
      const taskPath = task.path ?? projectPath;
      let worktree = false;
      let branch = false;
      const wantsBranch = !task.worktree && task.branch;
      if ((task.worktree || wantsBranch) && taskPath && window.api?.git) {
        const res = (await window.api.git.status(taskPath)) as
          { status?: { repo?: boolean } } | undefined;
        const repo = res?.status?.repo === true;
        worktree = task.worktree && repo;
        branch = wantsBranch && repo;
        if (!repo) {
          const ok = await confirmDialog(
            task.worktree
              ? {
                  title: 'Run without a worktree?',
                  description:
                    'This task’s working folder isn’t inside a git repository, so the session can’t get an isolated worktree and branch. Create the session directly in that folder instead?',
                  confirmLabel: 'Create session',
                }
              : {
                  title: 'Run without a branch?',
                  description:
                    'This task’s working folder isn’t inside a git repository, so the session can’t start on a new branch. Create the session directly in that folder instead?',
                  confirmLabel: 'Create session',
                },
          );
          if (!ok) return;
        }
      }
      // Attached images ride along as FILES in the session's own folder rather
      // than as absolute paths into the app's storage - an agent confined to its
      // working directory can read these without a permission prompt. They land
      // under a self-ignoring `.double0/`, so nothing shows up in git status.
      // The caller passes the list when it has just written it (the details
      // dialog's Save); otherwise the board's live copy is current enough.
      const attached = images ?? (imagesByTask.get(task.id) ?? []).map(refOfStored);
      let imagePaths: string[] = [];

      // The prompt is the title plus the description on the next line (title
      // alone when there's no description), then the relative path of every
      // attached image; single-quoted for the shell so newlines/quotes survive.
      const buildPrompt = (paths: string[]): string =>
        [
          task.title.trim(),
          task.description.trim(),
          paths.length ? `Attached images:\n${paths.map((p) => `- ${p}`).join('\n')}` : '',
        ]
          .filter(Boolean)
          .join('\n\n');

      // Which CLI a card launches is a setting (Settings → Tasks); read at
      // launch time so a change applies to the next card without a reload.
      const agent = getDefaultTaskAgent();

      const sessionId = await launchSession({
        name: task.title,
        // The session IS an agent session, so the agent's plain command is what
        // it stores - "+" terminals (and a respawn after an app restart) launch
        // the agent without a prompt. The card's prompt is one-shot: it rides
        // the first spawn only, instead of being frozen as the session's
        // command and re-sent every time.
        startCommand: plainCommand(agent.command),
        // Resolved after the worktree exists: copy the images in, then name them
        // in the prompt by the paths they actually landed at.
        firstRunCommand: async ({ cwd }) => {
          // A remote worktree gets them over its host's files;
          // a host that is away answers an error and the prompt then
          // names no images.
          if (attached.length > 0 && cwd) {
            const res = await window.api?.taskImages?.copyToDir({
              taskId: task.id,
              destDir: cwd,
              files: attached,
            });
            // A copy failure just means the prompt won't cite images - the
            // session still launches with the title and description.
            imagePaths = res?.paths ?? [];
          }
          return taskLaunchLine(agent.command, buildPrompt(imagePaths));
        },
        agentLabel: agent.name,
        runOnNewTerminal: true,
        projectId,
        projectPath,
        ownerId: LOCAL_OWNER,
        worktree,
        branch,
        // No setup command of its own: the project's worktree setup applies
        // (Settings → Worktrees), copy list included.
        // The card's working folder: the launcher cuts the worktree from the
        // repo containing it and roots the session there.
        rootPath: task.path ?? null,
      });
      if (!sessionId) return;
      // Link the session and move the card to the top of the "In Progress"
      // column (by name - columns are user-editable; no match leaves the card
      // in place). The board stays open - the session is opened via the strip.
      const target = columns.find((c) => /in.?progress/i.test(c.name)) ?? null;
      const targetTasks = target ? boardTasks.filter((t) => t.columnId === target.id) : [];
      tasksCollection.update(task.id, (draft) => {
        draft.sessionId = sessionId;
        if (target && task.columnId !== target.id) {
          draft.columnId = target.id;
          draft.sortOrder = prependOrder(targetTasks);
        }
      });
    },
    [projectId, projectPath, columns, boardTasks, imagesByTask],
  );

  const openTaskSession = useCallback<TasksContextValue['openTaskSession']>(
    (task) => {
      if (!task.sessionId) return;
      onClose();
      void navigate({ to: '/sessions/$sessionId', params: { sessionId: task.sessionId } });
    },
    [navigate, onClose],
  );

  const value = useMemo<TasksContextValue>(
    () => ({
      projectId,
      projectPath,
      board,
      columns,
      tasksByColumn,
      visibleCount: filteredTasks.length,
      searchTotal: taggedTasks.length,
      columnTotals,
      totalCount: activeTasks.length,
      archivedCount,
      archivedTasks,
      archivedMatches,
      tags,
      tagCounts,
      tagIdsByTask,
      imagesByTask,
      sessionsById,
      source,
      setSource: selectSource,
      query,
      setQuery,
      tagFilter,
      setTagFilter,
      openTask,
      addTask,
      updateTask,
      archiveTask,
      unarchiveTask,
      deleteTask,
      moveTask,
      addColumn,
      deleteColumn,
      reorderColumn,
      addTag,
      deleteTag,
      toggleTaskTag,
      setTaskTags,
      createSessionFromTask,
      openTaskSession,
    }),
    [
      projectId,
      projectPath,
      board,
      columns,
      tasksByColumn,
      filteredTasks.length,
      taggedTasks.length,
      columnTotals,
      activeTasks.length,
      archivedCount,
      archivedTasks,
      archivedMatches,
      tags,
      tagCounts,
      tagIdsByTask,
      imagesByTask,
      sessionsById,
      source,
      selectSource,
      query,
      tagFilter,
      openTask,
      addTask,
      updateTask,
      archiveTask,
      unarchiveTask,
      deleteTask,
      moveTask,
      addColumn,
      deleteColumn,
      reorderColumn,
      addTag,
      deleteTag,
      toggleTaskTag,
      setTaskTags,
      createSessionFromTask,
      openTaskSession,
    ],
  );

  return (
    <TasksContext.Provider value={value}>
      {children}
      <TaskDetailsDialog target={dialogTarget} onClose={() => setDialogTarget(null)} />
    </TasksContext.Provider>
  );
}
