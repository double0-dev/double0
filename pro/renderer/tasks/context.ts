import { createContext, useContext } from 'react';
import type { AgentSession } from '@renderer/lib/collections';
import type { Task, TaskBoard, TaskColumn, TaskImage, TaskTag } from '../db/collections';
import type { TaskImageRef } from './image-refs';

// Context + hook for the workspace Tasks tool (see workspace/tasks/tasks-provider.tsx
// for the provider). Kept JSX-free in lib/ so component files export only
// components. Everything is local-first: the provider reads the TanStack DB
// collections and writes straight back to them.

/** The dock panel's source list: the local board, or the project's Jira board. */
export type TaskSource = 'local' | 'jira';

/** Preset palette for tag/column dots - first unused color is preselected. */
export const TASK_COLORS = [
  '#f87171',
  '#fbbf24',
  '#a8c945',
  '#34d399',
  '#60a5fa',
  '#a78bfa',
  '#f472b6',
  '#a1a1aa',
] as const;

export type NewTaskSeed = { columnId: string | null };

export type TasksContextValue = {
  projectId: string | null;
  /** The project's folder - the default working folder for every task, and the
   * root of the folder picker in the details dialog. */
  projectPath: string | null;
  /** The project's default board (lazily seeded); null while there's none yet. */
  board: TaskBoard | null;
  /** The board's columns, in manual order. */
  columns: TaskColumn[];
  /** Active (non-archived) tasks per column id, filters applied, in manual order. */
  tasksByColumn: Map<string, Task[]>;
  /** Active task count with filters applied (the toolbar count). */
  visibleCount: number;
  /** Active tasks the tag filter leaves - the `of N` while a search narrows. */
  searchTotal: number;
  /** Per-column task counts before the text query (tag filter applied) - a
   * column head reads `n of <this>` while searching. */
  columnTotals: Map<string, number>;
  /** Unfiltered active task count (the dock's LOCAL › Tasks row). */
  totalCount: number;
  archivedCount: number;
  /** Archived tasks, most recently archived first (the archive popover). */
  archivedTasks: Task[];
  /** Archived tasks the dock query matches (empty without a query) - the
   * board's ARCHIVED search column. */
  archivedMatches: Task[];
  /** The project's tags (insertion order) + per-tag active-task counts. */
  tags: TaskTag[];
  tagCounts: Map<string, number>;
  /** A task's assigned tag ids (tag-list order) - tasks can carry several. */
  tagIdsByTask: Map<string, string[]>;
  /** A task's attached images in strip order (metadata only; bytes live on disk). */
  imagesByTask: Map<string, TaskImage[]>;
  /** Sessions by id, to resolve a task's linked session (status strip). */
  sessionsById: Map<string, AgentSession>;

  source: TaskSource;
  setSource: (source: TaskSource) => void;
  query: string;
  setQuery: (query: string) => void;
  tagFilter: string | null;
  setTagFilter: (tagId: string | null) => void;

  /** Open the details dialog: a task id to edit, or a seed to create. */
  openTask: (target: Task | NewTaskSeed) => void;

  /** Create a task; returns its id so the caller can attach images to it. */
  addTask: (input: {
    title: string;
    description: string;
    tagIds: string[];
    columnId: string | null;
    /** Working folder for the task's session; null = the project root. */
    path?: string | null;
    /** Cut an isolated worktree + branch when a session is created (default false). */
    worktree?: boolean;
    /** Without a worktree: switch the working folder to a new branch first (default false). */
    branch?: boolean;
  }) => string | null;
  updateTask: (
    id: string,
    patch: {
      title?: string;
      description?: string;
      path?: string | null;
      worktree?: boolean;
      branch?: boolean;
    },
  ) => void;
  archiveTask: (id: string) => void;
  /** Restore to its original column when it still exists, else the first. */
  unarchiveTask: (id: string) => void;
  deleteTask: (id: string) => void;
  /** Move a card: target column + the sortOrder computed for its drop slot. */
  moveTask: (id: string, columnId: string, sortOrder: number) => void;

  addColumn: (name: string, color: string) => void;
  /** Confirms when the column still has tasks (they archive first). */
  deleteColumn: (id: string) => Promise<void>;
  reorderColumn: (id: string, sortOrder: number) => void;

  /** Create a tag; returns it so callers can immediately assign/select it. */
  addTag: (name: string, color: string) => TaskTag | null;
  /** Confirms when the tag is still assigned (those tasks lose it). */
  deleteTag: (id: string) => Promise<void>;
  /** Add/remove one tag on a task (the card menu's checklist). */
  toggleTaskTag: (taskId: string, tagId: string) => void;
  /** Reconcile a task's tag set to exactly `tagIds` (the dialog's Save). */
  setTaskTags: (taskId: string, tagIds: string[]) => void;

  /**
   * Launch an agent session from a card, link + move it. The card's `worktree`
   * flag decides whether it gets an isolated worktree + branch or runs straight
   * in its working folder - there, on a new branch when its `branch` flag is set. `images` overrides the board's copy - the details
   * dialog passes what it just saved, which no live query has caught up with yet.
   */
  createSessionFromTask: (task: Task, images?: TaskImageRef[]) => Promise<void>;
  /** Navigate to a card's linked session. */
  openTaskSession: (task: Task) => void;
};

export const TasksContext = createContext<TasksContextValue | null>(null);

export function useTasks(): TasksContextValue {
  const value = useContext(TasksContext);
  if (!value) throw new Error('useTasks must be used inside a TasksProvider');
  return value;
}
