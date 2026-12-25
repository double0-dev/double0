import { useMemo } from 'react';
import { useLiveQuery } from '@tanstack/react-db';
import { projectsCollection } from '@renderer/lib/collections';
import { sortProjects } from '@renderer/lib/project-order';
import { SettingToggleRow } from '@renderer/routes/_app/-components/settings/settings-controls';
import { projectAgentToolsCollection } from '../db/collections';
import { agentToolsOf, setProjectAgentTools } from './agent-tools';
import { D0ActivitySection } from './d0-activity-section';

const SECTION_LABEL =
  'text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold tracking-[0.8px] text-foreground-subtle';

/**
 * Settings › Agent tools: per
 * project, what its agents may do with the `d0` command - the switches are
 * written here only, never through `d0` - and what they did, with Undo. The
 * browser's two switches stay in Settings › Browser. Only the namespaces
 * that exist show a switch; the others join with their milestone.
 */
export function AgentToolsSection() {
  const { data: projects } = useLiveQuery((q) => q.from({ project: projectsCollection }));
  const { data: settings } = useLiveQuery((q) => q.from({ row: projectAgentToolsCollection }));
  const ordered = useMemo(() => sortProjects(projects ?? []), [projects]);
  const byProject = useMemo(() => new Map((settings ?? []).map((r) => [r.id, r])), [settings]);
  const names = useMemo(() => new Map(ordered.map((p) => [p.id, p.name])), [ordered]);
  return (
    <div className="flex flex-col gap-6">
      <p className="text-xs text-foreground-muted">
        Agents in a double0 terminal (and you, at a prompt) work the app with the d0 command. Run d0
        --help in a terminal for the list. Whether agents may drive the browser is set in Settings ›
        Browser.
      </p>
      {ordered.length === 0 ? (
        <p className="text-xs text-foreground-subtle">No projects yet.</p>
      ) : (
        ordered.map((p) => {
          const tools = agentToolsOf(byProject.get(p.id));
          return (
            <section key={p.id} className="flex flex-col gap-3" aria-label={p.name}>
              <h3 className={SECTION_LABEL}>{p.name.toUpperCase()}</h3>
              <div className="flex flex-col gap-4 rounded-md border border-border bg-surface px-4 py-3.5">
                <SettingToggleRow
                  title="Run commands"
                  description="Agents list, add, run and remove this project's saved commands with d0 commands. What an agent adds waits for you to keep it before an agent can run it."
                  checked={tools.commands}
                  onChange={(on) => setProjectAgentTools(p.id, { commands: on })}
                />
                <SettingToggleRow
                  title="Workspace"
                  description="Agents open files and terminal tabs beside them, read what those tabs print, notify you, and list this project's sessions and dev servers. A tab that runs a command an agent wrote asks you first, once per session."
                  checked={tools.workspace}
                  onChange={(on) => setProjectAgentTools(p.id, { workspace: on })}
                />
                <SettingToggleRow
                  title="Tasks"
                  description="Agents list this project's Tasks board and add or move cards with d0 tasks - the local board, never Jira. A card shows which agent added it, and starting its session asks you first."
                  checked={tools.tasks}
                  onChange={(on) => setProjectAgentTools(p.id, { tasks: on })}
                />
                <SettingToggleRow
                  title="Devices"
                  description="Agents look at and drive the session's simulators and phones with d0 device: read the screen and the app's logs, tap, type, install and launch. Acting on a device asks you first, once per session and device; opening a link asks every time."
                  checked={tools.devices}
                  onChange={(on) => setProjectAgentTools(p.id, { devices: on })}
                />
                <SettingToggleRow
                  title="Start sessions"
                  description="Agents start sessions of this project on a new worktree, prompt idle ones and wait for them with d0 session. Every start and every prompt asks you first, showing the prompt as written; a session an agent started cannot start or prompt others. Off by default."
                  checked={tools.sessions}
                  onChange={(on) => setProjectAgentTools(p.id, { sessions: on })}
                />
              </div>
            </section>
          );
        })
      )}
      <D0ActivitySection projectNames={names} />
    </div>
  );
}
