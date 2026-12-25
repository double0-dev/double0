import { useMemo } from 'react';
import { useLiveQuery } from '@tanstack/react-db';
import { projectsCollection } from '@renderer/lib/collections';
import { sortProjects } from '@renderer/lib/project-order';
import { projectBrowserCollection } from '../db/collections';
import { browserPolicyOf, setProjectBrowser } from './project-browser';
import { SettingToggleRow } from '@renderer/routes/_app/-components/settings/settings-controls';

const SECTION_LABEL =
  'text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold tracking-[0.8px] text-foreground-subtle';

/**
 * Settings → Browser:
 * per project, whether its sessions'
 * agents may drive the browser tabs with `d0 browser`, and whether they may
 * run their own JavaScript in a page.
 * Leaving localhost always asks, whatever is set here.
 */
export function BrowserSettingsSection() {
  const { data: projects } = useLiveQuery((q) => q.from({ project: projectsCollection }));
  const { data: settings } = useLiveQuery((q) => q.from({ row: projectBrowserCollection }));
  const ordered = useMemo(() => sortProjects(projects ?? []), [projects]);
  const byProject = useMemo(() => new Map((settings ?? []).map((r) => [r.id, r])), [settings]);
  if (ordered.length === 0)
    return <p className="text-xs text-foreground-subtle">No projects yet.</p>;
  return (
    <div className="flex flex-col gap-6">
      {ordered.map((p) => {
        const policy = browserPolicyOf(byProject.get(p.id));
        return (
          <section key={p.id} className="flex flex-col gap-3" aria-label={p.name}>
            <h3 className={SECTION_LABEL}>{p.name.toUpperCase()}</h3>
            <div className="flex flex-col gap-4 rounded-md border border-border bg-surface px-4 py-3.5">
              <SettingToggleRow
                title="Agents can use the browser"
                description="Agents in this project's sessions open, click and read browser tabs with d0 browser. Leaving localhost always asks."
                checked={policy.agents}
                onChange={(on) => setProjectBrowser(p.id, { agentBrowser: on })}
              />
              <SettingToggleRow
                title="Allow eval"
                description="Lets an agent run its own JavaScript in the page. Off unless you trust what runs here."
                checked={policy.eval}
                disabled={!policy.agents}
                onChange={(on) => setProjectBrowser(p.id, { agentBrowserEval: on })}
              />
            </div>
          </section>
        );
      })}
    </div>
  );
}
