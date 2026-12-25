import { LOCAL_OWNER } from '@renderer/lib/local-user';
import { projectBrowserCollection, type ProjectBrowser } from '../db/collections';

/**
 * A project's browser settings (Settings › Browser): whether agents in its
 * sessions may drive its browser tabs with `d0 browser`, and whether they may
 * run their own JavaScript in a page. Kept in `project_browser`, one row per
 * project under the project's id;
 * a project without a row has the defaults.
 */
export type BrowserPolicy = { agents: boolean; eval: boolean };

export const DEFAULT_BROWSER_POLICY: BrowserPolicy = { agents: true, eval: false };

/** What a row (or its absence) allows. Eval needs the browser itself. */
export function browserPolicyOf(
  row: Pick<ProjectBrowser, 'agentBrowser' | 'agentBrowserEval'> | undefined,
): BrowserPolicy {
  if (!row) return DEFAULT_BROWSER_POLICY;
  return { agents: row.agentBrowser, eval: row.agentBrowser && row.agentBrowserEval };
}

/**
 * The policy of `projectId`, read once the table is loaded: an agent's first
 * request may come before anything in the window subscribed to it, and the
 * defaults would allow what the user switched off.
 */
export async function projectBrowserPolicy(
  projectId: string | null | undefined,
): Promise<BrowserPolicy> {
  if (!projectId) return DEFAULT_BROWSER_POLICY;
  await projectBrowserCollection.preload();
  return browserPolicyOf(projectBrowserCollection.get(projectId));
}

/** Change one or both switches of `projectId`, creating its row on the first change. */
export function setProjectBrowser(
  projectId: string,
  patch: Partial<Pick<ProjectBrowser, 'agentBrowser' | 'agentBrowserEval'>>,
): void {
  if (projectBrowserCollection.has(projectId)) {
    projectBrowserCollection.update(projectId, (draft) => {
      Object.assign(draft, patch);
    });
    return;
  }
  const now = new Date();
  projectBrowserCollection.insert({
    id: projectId,
    agentBrowser: DEFAULT_BROWSER_POLICY.agents,
    agentBrowserEval: DEFAULT_BROWSER_POLICY.eval,
    ...patch,
    ownerId: LOCAL_OWNER,
    createdAt: now,
    updatedAt: now,
  });
}
