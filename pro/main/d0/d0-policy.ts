/**
 * Whether a project's agents may use a `d0` namespace:
 * the per-project
 * switches (`project_agent_tools`, read in main per request - never a
 * window's answer), their defaults when the project has no row, and the
 * line a refusal prints (exit 2). Pure.
 */
import type { D0Namespace, D0Switch } from './d0-registry';

/** The switches as stored; a missing row (or column) is the default. */
export type AgentToolsRow = {
  commands?: boolean | null;
  workspace?: boolean | null;
  tasks?: boolean | null;
  sessions?: boolean | null;
  devices?: boolean | null;
};

/** No row = commands, workspace, tasks and devices on; starting other sessions off. */
export const AGENT_TOOLS_DEFAULTS = {
  commands: true,
  workspace: true,
  tasks: true,
  sessions: false,
  devices: true,
} as const;

export type AgentToolsSwitch = keyof typeof AGENT_TOOLS_DEFAULTS;

/** The switches in force for a project. */
export function agentToolsOf(
  row: AgentToolsRow | null | undefined,
): Record<AgentToolsSwitch, boolean> {
  const out = { ...AGENT_TOOLS_DEFAULTS } as Record<AgentToolsSwitch, boolean>;
  if (!row) return out;
  for (const key of Object.keys(AGENT_TOOLS_DEFAULTS) as AgentToolsSwitch[]) {
    const v = row[key];
    if (typeof v === 'boolean') out[key] = v;
  }
  return out;
}

/** What the Settings section calls each switch (the refusal names it). */
export const SWITCH_LABELS: Record<D0Switch, string> = {
  agentBrowser: 'Browser',
  commands: 'Run commands',
  workspace: 'Workspace',
  tasks: 'Tasks',
  sessions: 'Start sessions',
  devices: 'Devices',
};

export type PolicyVerdict = { ok: true } | { ok: false; line: string };

/**
 * May the caller's project use `ns`? The browser's switch is read where it
 * always was (the window), so it passes here.
 */
export function policyFor(ns: D0Namespace, row: AgentToolsRow | null | undefined): PolicyVerdict {
  if (ns.switch === 'agentBrowser') return { ok: true };
  if (agentToolsOf(row)[ns.switch]) return { ok: true };
  return {
    ok: false,
    line: `agents may not use d0 ${ns.name} in this session's project (double0 Settings › Agent tools › ${SWITCH_LABELS[ns.switch]})`,
  };
}
