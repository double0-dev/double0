import { ipcRenderer } from 'electron';
import type {
  JiraBoardColumn,
  JiraIssueDetail,
  JiraProject,
  JiraSearchResult,
  JiraTransition,
  JiraUser,
} from '../main/jira/jira-parse';

/** Auth trio every Jira ticket call carries (from the jira_connections row). */
type JiraAuthArgs = { connectionId: string; site: string; email: string };

/**
 * Jira Cloud (Settings → Integrations → Jira + the Tasks tool's Jira board).
 * Connection ROWS live in the jira_connections table (generic db bridge);
 * main only keeps each connection's API token (keychain-encrypted, keyed by
 * connection id) and does the HTTP. Ticket calls carry site/email from the
 * row so main never reads the DB for them.
 */
export const jiraBridge = {
  /** Validate site+email+token against /myself and store the token. */
  connect: (
    connectionId: string,
    site: string,
    email: string,
    token: string,
  ): Promise<{ site?: string; account?: JiraUser; error?: string }> =>
    ipcRenderer.invoke('jira:connect', { connectionId, site, email, token }),
  /** Forget the stored token (the caller deletes the row itself). */
  disconnect: (connectionId: string): Promise<{ ok?: boolean; error?: string }> =>
    ipcRenderer.invoke('jira:disconnect', { connectionId }),
  /** Which connections have a readable token on THIS machine. */
  tokenStates: (
    connectionIds: string[],
  ): Promise<{ states?: Record<string, boolean>; error?: string }> =>
    ipcRenderer.invoke('jira:tokenStates', { connectionIds }),
  /** Pickable Jira projects for the Settings board mapping. */
  projects: (auth: JiraAuthArgs): Promise<{ projects?: JiraProject[]; error?: string }> =>
    ipcRenderer.invoke('jira:projects', auth),
  /** One board column = one search; withCount adds the true match total. */
  search: (
    auth: JiraAuthArgs,
    query: { jql: string; projectKey?: string; withCount?: boolean },
  ): Promise<{ result?: JiraSearchResult; error?: string }> =>
    ipcRenderer.invoke('jira:search', { ...auth, ...query }),
  /** Full ticket for the details dialog (description + comments). */
  issue: (auth: JiraAuthArgs, key: string): Promise<{ issue?: JiraIssueDetail; error?: string }> =>
    ipcRenderer.invoke('jira:issue', { ...auth, key }),
  /** Cheap "anything changed?" probe (approximate-count) for live polling. */
  changedCount: (auth: JiraAuthArgs, jql: string): Promise<{ count?: number; error?: string }> =>
    ipcRenderer.invoke('jira:changedCount', { ...auth, jql }),
  /** The project board's columns (name + mapped status ids), for
   * column-level moves. Empty when the project has no software board. */
  boardColumns: (
    auth: JiraAuthArgs,
    projectKey: string,
  ): Promise<{ columns?: JiraBoardColumn[]; error?: string }> =>
    ipcRenderer.invoke('jira:boardColumns', { ...auth, projectKey }),
  /** The moves this ticket's workflow allows right now. */
  transitions: (
    auth: JiraAuthArgs,
    key: string,
  ): Promise<{ transitions?: JiraTransition[]; error?: string }> =>
    ipcRenderer.invoke('jira:transitions', { ...auth, key }),
  /** Execute one of those moves. */
  transition: (
    auth: JiraAuthArgs,
    key: string,
    transitionId: string,
  ): Promise<{ ok?: boolean; error?: string }> =>
    ipcRenderer.invoke('jira:transition', { ...auth, key, transitionId }),
};
