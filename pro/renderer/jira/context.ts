import { createContext, useContext } from 'react';
import type { AgentSession } from '@renderer/lib/collections';
import type { JiraBoard, JiraColumn, JiraConnection, JiraPlacement } from '../db/collections';

// Context + hook for the Tasks tool window's Jira board (provider:
// workspace/jira/jira-provider.tsx). JSX-free in lib/ so component files
// export only components. The ticket shapes mirror src/main/jira-parse.ts -
// window.api.jira is typed by the preload contract, so drift fails the
// typecheck.

export type JiraStatusCategory = 'new' | 'indeterminate' | 'done';

export type JiraUser = { accountId: string; displayName: string };

export type JiraTicket = {
  key: string;
  summary: string;
  status: string;
  statusId: string | null;
  statusCategory: JiraStatusCategory;
  issueType: string;
  priority: string | null;
  assignee: JiraUser | null;
  reporter: JiraUser | null;
  storyPoints: number | null;
  sprint: string | null;
  components: string[];
  updated: string | null;
};

/** Inline runs + structural blocks (mirror jira-parse.ts adfToBlocks). */
export type JiraInlineRun = {
  text: string;
  code?: boolean;
  strong?: boolean;
  em?: boolean;
  href?: string;
};

export type JiraTextBlock =
  | { type: 'paragraph'; runs: JiraInlineRun[] }
  | { type: 'heading'; level: number; runs: JiraInlineRun[] }
  | { type: 'list'; ordered: boolean; items: JiraInlineRun[][] }
  | { type: 'code'; text: string }
  | { type: 'quote'; runs: JiraInlineRun[] }
  | { type: 'media'; label: string };

export type JiraComment = { author: string; created: string | null; body: JiraTextBlock[] };

export type JiraIssueDetail = JiraTicket & {
  descriptionBlocks: JiraTextBlock[];
  comments: JiraComment[];
  commentCount: number;
};

export type JiraTransition = {
  id: string;
  name: string;
  toStatus: string;
  toStatusId: string | null;
  toCategory: JiraStatusCategory;
  hasScreen: boolean;
};

/** A Jira software-board column (mirror jira-parse.ts): moving a ticket to a
 * column = transitioning it to one of the column's mapped statuses. */
export type JiraBoardColumn = {
  name: string;
  statusIds: string[];
  statuses: { id: string; name: string; category: JiraStatusCategory }[];
};

/** Status-chip + dot styling per Jira status category
 *. */
export const JIRA_STATUS_META: Record<JiraStatusCategory, { chip: string; dot: string }> = {
  new: {
    chip: 'bg-[#a1a1aa]/12 text-[#71717a] dark:text-[#a1a1aa]',
    dot: 'bg-[#a1a1aa]',
  },
  indeterminate: {
    chip: 'bg-[#2563eb]/8 text-[#2563eb] dark:bg-[#2563eb]/12 dark:text-[#60a5fa]',
    dot: 'bg-[#2563eb]',
  },
  done: {
    chip: 'bg-[#10b981]/8 text-[#059669] dark:bg-[#10b981]/12 dark:text-[#34d399]',
    dot: 'bg-[#10b981]',
  },
};

/** A rendered board entry: the ticket plus its local state. `bucketColor` is
 * set on FEED copies of a bucketed ticket (the duplicate-tint). */
export type JiraCard = {
  ticket: JiraTicket;
  placement: JiraPlacement | null;
  bucketColor: string | null;
};

export type JiraAuth = { connectionId: string; site: string; email: string };

export type JiraColumnInput =
  { kind: 'filter'; name: string; jql: string } | { kind: 'local'; name: string; color: string };

export type JiraContextValue = {
  /** All connected sites (drives the dock section + settings). */
  connections: JiraConnection[];
  /** The current project's board mapping, or null when unmapped. */
  board: JiraBoard | null;
  connection: JiraConnection | null;
  /** Token readable on this machine? null until probed. */
  tokenOk: boolean | null;
  auth: JiraAuth | null;
  columns: JiraColumn[];
  cardsByColumn: Map<string, JiraCard[]>;
  /** Query-match totals for filter columns (can exceed the page). */
  totalsByColumn: Map<string, number>;
  placementByKey: Map<string, JiraPlacement>;
  sessionsById: Map<string, AgentSession>;
  loading: boolean;
  syncError: string | null;
  lastSyncAt: Date | null;
  refresh: () => void;
  /** Claim a ticket into a local column (null un-buckets). */
  moveTicket: (key: string, columnId: string | null, sortOrder?: number) => void;
  openTicket: (ticket: JiraTicket) => void;
  addColumn: (input: JiraColumnInput) => void;
  updateColumn: (id: string, patch: { name?: string; jql?: string; color?: string }) => void;
  deleteColumn: (id: string) => Promise<void>;
  /** Drag-to-reorder: the column's new fractional sortOrder. */
  reorderColumn: (id: string, sortOrder: number) => void;
  /** Open the create/edit column dialog (hosted by the provider so menus
   * anywhere on the board can reach it). `initialKind` preselects the type
   * when creating. */
  openColumnEditor: (column: JiraColumn | null, initialKind?: 'filter' | 'local') => void;
  /** Live "Valid query · N matching tickets" preview for the column dialog. */
  previewQuery: (
    jql: string,
  ) => Promise<{ tickets: JiraTicket[]; total: number } | { error: string }>;
  /** The Jira board's columns (TODO/BLOCKED/…), [] when the project has no
   * software board - menus then fall back to raw transitions. */
  boardColumns: JiraBoardColumn[];
  /** Move a ticket to a board column (resolves the matching transition;
   * errors surface on the board toolbar). */
  moveToJiraColumn: (key: string, column: JiraBoardColumn) => Promise<void>;
  /** Per-ticket workflow moves, cached per key until the next refresh. */
  transitionsFor: (key: string) => Promise<JiraTransition[]>;
  /** Moves the ticket in Jira, then reads it back: `ticket` is the settled
   * copy (null when the read-back failed). It overlays the feeds at once,
   * and the re-fetch keeps retrying until Jira's search index - which lags
   * a transition by a few seconds - reflects the move. */
  applyTransition: (
    key: string,
    transitionId: string,
  ) => Promise<
    { error: string; ticket?: undefined } | { error?: undefined; ticket: JiraTicket | null }
  >;
  issueDetail: (key: string) => Promise<JiraIssueDetail | { error: string }>;
  /** `worktree` and `branch` default to false - the card menu offers no
   * choice; the details dialog's ticks do (its probe also rules out non-repo
   * projects). `branch` only applies without a worktree. `extraPrompt` is
   * the dialog's add-on, appended to the ticket's prompt. */
  startTicketSession: (
    ticket: JiraTicket,
    opts?: { worktree?: boolean; branch?: boolean; extraPrompt?: string },
  ) => Promise<void>;
  openTicketSession: (key: string) => void;
  openInJira: (key: string) => void;
  /** Where ticket sessions run (the project root) - the details dialog's
   * worktree tick probes it for a repo. */
  projectPath: string | null;
};

export const JiraContext = createContext<JiraContextValue | null>(null);

export function useJira(): JiraContextValue {
  const value = useContext(JiraContext);
  if (!value) throw new Error('useJira must be used inside a JiraProvider');
  return value;
}
