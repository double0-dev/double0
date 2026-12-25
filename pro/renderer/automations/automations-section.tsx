import { useMemo, useState } from 'react';
import { useLiveQuery } from '@tanstack/react-db';
import { Trash2 } from 'lucide-react';
import { projectsCollection } from '@renderer/lib/collections';
import { sortProjects } from '@renderer/lib/project-order';
import { Toggle } from '@renderer/routes/_app/-components/settings/settings-controls';
import {
  projectAutomationsCollection,
  projectCommandsCollection,
  type ProjectAutomation,
  type ProjectCommand,
} from '../db/collections';
import { savedCommandLabel } from '../commands/saved-commands';
import {
  ACTIONS,
  ALLOWED_ACTIONS,
  MAX_WAIT_MINUTES,
  MIN_WAIT_MINUTES,
  TRIGGERS,
  ruleProblem,
  type Action,
  type Trigger,
} from '../../main/automations/rules-model';
import {
  addRule,
  draftProblem,
  emptyDraft,
  removeRule,
  ruleSentence,
  setRuleEnabled,
  withTrigger,
  type RuleDraft,
} from './automations';

const SECTION_LABEL =
  'text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold tracking-[0.8px] text-foreground-subtle';
const SELECT =
  'h-7 rounded-md border border-border bg-input px-2 text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground outline-none focus:border-ring focus:ring-2 focus:ring-ring/30';

const TRIGGER_LABEL: Record<Trigger, string> = {
  'session-finished': 'A session finishes a turn',
  'session-waiting': 'A session waits for me',
  'pipeline-failed': "CI fails on a session's branch",
};
const ACTION_LABEL: Record<Action, string> = {
  'run-command': 'Run a saved command',
  notify: 'Notify me',
  'send-ci-log': "Send the failed jobs' logs to its agent",
};

/** What a rule's line says beside it, when it will not run as written. */
function ruleNote(rule: ProjectAutomation, command: ProjectCommand | undefined): string | null {
  const problem = ruleProblem(rule);
  if (problem) return `Does nothing: ${problem}.`;
  if (rule.action !== 'run-command') return null;
  if (!command) return 'Does nothing: its command is gone.';
  if (command.addedBy)
    return 'Does nothing until you keep this command - an agent added it. Keep it in the Commands dock.';
  if (!command.command.trim()) return 'Does nothing: the command is a blank terminal.';
  return null;
}

function ProjectRules({
  projectId,
  name,
  rules,
  commands,
}: {
  projectId: string;
  name: string;
  rules: ProjectAutomation[];
  commands: ProjectCommand[];
}) {
  const [draft, setDraft] = useState<RuleDraft>(emptyDraft);
  const byId = useMemo(() => new Map(commands.map((c) => [c.id, c])), [commands]);
  // Only a command the user owns can be picked: one an agent added runs
  // nowhere unattended until the user keeps it.
  const runnable = commands.filter((c) => !c.addedBy && c.command.trim());
  const problem = draftProblem(draft, rules.length);
  return (
    <section className="flex flex-col gap-3" aria-label={name}>
      <h3 className={SECTION_LABEL}>{name.toUpperCase()}</h3>
      <div className="flex flex-col gap-3 rounded-md border border-border bg-surface px-4 py-3.5">
        {rules.length === 0 ? (
          <p className="text-xs text-foreground-subtle">No rules yet.</p>
        ) : (
          <ul className="flex flex-col gap-2.5">
            {rules.map((rule) => {
              const command = rule.commandId ? byId.get(rule.commandId) : undefined;
              const sentence = ruleSentence(
                rule,
                rule.action === 'run-command'
                  ? command
                    ? savedCommandLabel(command)
                    : null
                  : null,
              );
              const note = ruleNote(rule, command);
              return (
                <li key={rule.id} className="flex items-start gap-3">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="break-words text-[length:calc(13px*var(--ui-font-scale,1))] text-foreground">
                      {sentence}
                    </span>
                    {note && <span className="text-xs text-warning">{note}</span>}
                  </div>
                  <Toggle
                    checked={rule.enabled}
                    onChange={(on) => setRuleEnabled(rule, on)}
                    label={`Turn on: ${sentence}`}
                  />
                  <button
                    type="button"
                    aria-label={`Remove: ${sentence}`}
                    onClick={() => removeRule(rule)}
                    className="shrink-0 rounded p-1 text-foreground-subtle hover:bg-muted hover:text-foreground"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
          <span className="text-xs text-foreground-muted">When</span>
          <select
            aria-label="When"
            value={draft.trigger}
            onChange={(e) => setDraft((d) => withTrigger(d, e.target.value as Trigger))}
            className={SELECT}
          >
            {TRIGGERS.map((t) => (
              <option key={t} value={t}>
                {TRIGGER_LABEL[t]}
              </option>
            ))}
          </select>
          {draft.trigger === 'session-waiting' && (
            <label className="flex items-center gap-1 text-xs text-foreground-muted">
              for
              <input
                aria-label="Minutes"
                type="number"
                min={MIN_WAIT_MINUTES}
                max={MAX_WAIT_MINUTES}
                value={draft.minutes ?? ''}
                onChange={(e) =>
                  setDraft((d) => ({
                    ...d,
                    minutes: e.target.value === '' ? null : Number(e.target.value),
                  }))
                }
                className={`${SELECT} w-16`}
              />
              minutes
            </label>
          )}
          <span className="text-xs text-foreground-muted">then</span>
          <select
            aria-label="Then"
            value={draft.action}
            onChange={(e) => setDraft((d) => ({ ...d, action: e.target.value as Action }))}
            className={SELECT}
          >
            {ACTIONS.filter((a) => ALLOWED_ACTIONS[draft.trigger].includes(a)).map((a) => (
              <option key={a} value={a}>
                {ACTION_LABEL[a]}
              </option>
            ))}
          </select>
          {draft.action === 'run-command' && (
            <select
              aria-label="Command"
              value={draft.commandId ?? ''}
              onChange={(e) => setDraft((d) => ({ ...d, commandId: e.target.value || null }))}
              className={SELECT}
            >
              <option value="">
                {runnable.length ? 'Pick a command' : 'No saved command of yours'}
              </option>
              {runnable.map((c) => (
                <option key={c.id} value={c.id}>
                  {savedCommandLabel(c)}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            // aria-disabled, not disabled: a disabled button shows no tooltip,
            // and the tooltip says why it cannot be added.
            aria-disabled={!!problem}
            title={problem ?? undefined}
            onClick={() => {
              if (problem) return;
              const last = rules.at(-1)?.sortOrder ?? 0;
              addRule(projectId, draft, last + 1);
              setDraft(emptyDraft());
            }}
            className="rounded px-2 py-0.5 text-[length:calc(12px*var(--ui-font-scale,1))] font-semibold text-primary hover:bg-primary/15 aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent"
          >
            Add rule
          </button>
        </div>
      </div>
    </section>
  );
}

/**
 * Settings › Automations: per
 * project, rules the user writes - when a session finishes a turn, waits
 * for them, or its CI fails, double0 runs a saved command of theirs,
 * notifies them, or sends the failed jobs' logs to the session's agent.
 * Written here only: agents cannot add, change or turn on a rule. What the
 * rules did is in Settings › Agent tools › Recent activity.
 */
export function AutomationsSection() {
  const { data: projects } = useLiveQuery((q) => q.from({ project: projectsCollection }));
  const { data: rules } = useLiveQuery((q) => q.from({ rule: projectAutomationsCollection }));
  const { data: commands } = useLiveQuery((q) => q.from({ cmd: projectCommandsCollection }));
  const ordered = useMemo(() => sortProjects(projects ?? []), [projects]);
  const rulesOf = useMemo(() => {
    const map = new Map<string, ProjectAutomation[]>();
    for (const r of [...(rules ?? [])].sort((a, b) => a.sortOrder - b.sortOrder))
      map.set(r.projectId, [...(map.get(r.projectId) ?? []), r]);
    return map;
  }, [rules]);
  const commandsOf = useMemo(() => {
    const map = new Map<string, ProjectCommand[]>();
    for (const c of commands ?? []) map.set(c.projectId, [...(map.get(c.projectId) ?? []), c]);
    return map;
  }, [commands]);
  return (
    <div className="flex flex-col gap-6">
      <p className="text-xs text-foreground-muted">
        Rules run by themselves when something happens in a session of the project. They fire only
        while double0 is open with a window, and a CI rule only while a window shows a session of
        the project. A turn counts as finished when the agent stops working - not when you answer a
        question it was waiting on, close its tab or stop it. A rule fires at most 3 times an hour
        for one session and never from the turn its own CI log started. A command rule runs only a
        command you own, with no question asked - but what it starts can be a script an agent edits
        (a package.json script, a Makefile target), so pick commands whose files you trust. Agents
        cannot add or change rules. What rules did is listed in Agent tools › Recent activity.
      </p>
      {ordered.length === 0 ? (
        <p className="text-xs text-foreground-subtle">No projects yet.</p>
      ) : (
        ordered.map((p) => (
          <ProjectRules
            key={p.id}
            projectId={p.id}
            name={p.name}
            rules={rulesOf.get(p.id) ?? []}
            commands={commandsOf.get(p.id) ?? []}
          />
        ))
      )}
    </div>
  );
}
