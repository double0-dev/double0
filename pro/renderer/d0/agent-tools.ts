import { LOCAL_OWNER } from '@renderer/lib/local-user';
import { projectAgentToolsCollection, type ProjectAgentTools } from '../db/collections';

/**
 * A project's `d0` switches (Settings › Agent tools): which namespaces its
 * agents may use. Kept in `project_agent_tools`, one row per project under
 * the project's id; no row = the defaults. Main reads them per request -
 * nothing here is trusted by the socket; this is only the user's editor.
 */
export type AgentToolsSwitches = Pick<
  ProjectAgentTools,
  'commands' | 'workspace' | 'tasks' | 'sessions' | 'devices'
>;

export const DEFAULT_AGENT_TOOLS: AgentToolsSwitches = {
  commands: true,
  workspace: true,
  tasks: true,
  sessions: false,
  devices: true,
};

export function agentToolsOf(row: AgentToolsSwitches | undefined): AgentToolsSwitches {
  return row
    ? {
        commands: row.commands,
        workspace: row.workspace,
        tasks: row.tasks,
        sessions: row.sessions,
        devices: row.devices,
      }
    : DEFAULT_AGENT_TOOLS;
}

/** Change switches of `projectId`, creating its row on the first change. */
export function setProjectAgentTools(projectId: string, patch: Partial<AgentToolsSwitches>): void {
  if (projectAgentToolsCollection.has(projectId)) {
    projectAgentToolsCollection.update(projectId, (draft) => {
      Object.assign(draft, patch);
    });
    return;
  }
  const now = new Date();
  projectAgentToolsCollection.insert({
    id: projectId,
    ...DEFAULT_AGENT_TOOLS,
    ...patch,
    ownerId: LOCAL_OWNER,
    createdAt: now,
    updatedAt: now,
  });
}
