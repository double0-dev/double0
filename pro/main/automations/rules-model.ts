/**
 * The user's automations: what a
 * rule may say. A fixed set of triggers and actions - no rule language - and
 * only the pairs that are safe to run with nobody watching: a saved command
 * the user owns, a notification, and the ship flow's failed-job log sent to
 * the session's agent. Nothing here runs text anyone typed into a rule, and
 * no rule starts or prompts a session but the CI one.
 * Pure: main's engine and the Settings editor both read it.
 */

export const TRIGGERS = ['session-finished', 'session-waiting', 'pipeline-failed'] as const;
export const ACTIONS = ['run-command', 'notify', 'send-ci-log'] as const;

export type Trigger = (typeof TRIGGERS)[number];
export type Action = (typeof ACTIONS)[number];

/** Which actions each trigger may take. */
export const ALLOWED_ACTIONS: Readonly<Record<Trigger, readonly Action[]>> = {
  'session-finished': ['run-command', 'notify'],
  'session-waiting': ['notify'],
  'pipeline-failed': ['send-ci-log', 'notify'],
};

/** A waiting rule's threshold, in minutes. */
export const MIN_WAIT_MINUTES = 1;
export const MAX_WAIT_MINUTES = 240;
export const DEFAULT_WAIT_MINUTES = 10;

/** Rules a project may hold. */
export const MAX_RULES_PER_PROJECT = 20;

/** A rule as the database keeps it (pro/main/db/schema.ts › projectAutomations). */
export type RuleRow = {
  id: string;
  projectId: string;
  trigger: string;
  action: string;
  commandId?: string | null;
  minutes?: number | null;
  enabled: boolean;
  sortOrder?: number;
};

/** A rule main can run: its words known, its pair allowed, what it needs there. */
export type Rule = {
  id: string;
  projectId: string;
  trigger: Trigger;
  action: Action;
  commandId: string | null;
  minutes: number | null;
  enabled: boolean;
};

const isTrigger = (v: string): v is Trigger => (TRIGGERS as readonly string[]).includes(v);
const isAction = (v: string): v is Action => (ACTIONS as readonly string[]).includes(v);

/**
 * Why a rule cannot run as written, or null. A row the Settings editor
 * would never write (another version's words, an edited database) is read
 * here, not trusted: it does nothing.
 */
export function ruleProblem(row: RuleRow): string | null {
  if (!isTrigger(row.trigger)) return 'its trigger is not one double0 knows';
  if (!isAction(row.action)) return 'its action is not one double0 knows';
  if (!ALLOWED_ACTIONS[row.trigger].includes(row.action))
    return 'that action cannot follow that trigger';
  if (row.action === 'run-command' && !row.commandId) return 'it names no command';
  if (row.trigger === 'session-waiting') {
    const m = row.minutes;
    if (
      typeof m !== 'number' ||
      !Number.isInteger(m) ||
      m < MIN_WAIT_MINUTES ||
      m > MAX_WAIT_MINUTES
    )
      return `its wait is not ${MIN_WAIT_MINUTES} to ${MAX_WAIT_MINUTES} minutes`;
  }
  return null;
}

/** The rule as main runs it, or null when it cannot run as written. */
export function readRule(row: RuleRow): Rule | null {
  if (ruleProblem(row)) return null;
  return {
    id: row.id,
    projectId: row.projectId,
    trigger: row.trigger as Trigger,
    action: row.action as Action,
    commandId: row.action === 'run-command' ? (row.commandId ?? null) : null,
    minutes: row.trigger === 'session-waiting' ? (row.minutes ?? null) : null,
    enabled: row.enabled,
  };
}

/** The enabled rules of `rows` a trigger fires, in the order given. */
export function rulesFor(trigger: Trigger, rows: readonly RuleRow[]): Rule[] {
  const out: Rule[] = [];
  // The editor holds a project to `MAX_RULES_PER_PROJECT`; a row past it (an
  // import, a hand edit) does nothing here either.
  for (const row of rows.slice(0, MAX_RULES_PER_PROJECT)) {
    const rule = readRule(row);
    if (rule && rule.enabled && rule.trigger === trigger) out.push(rule);
  }
  return out;
}

/** The trigger in words: "When a session finishes a turn". */
export function triggerText(trigger: Trigger, minutes?: number | null): string {
  switch (trigger) {
    case 'session-finished':
      return 'When a session finishes a turn';
    case 'session-waiting':
      return `When a session has waited for you ${minutes ?? DEFAULT_WAIT_MINUTES} minutes`;
    case 'pipeline-failed':
      return "When CI fails on a session's branch";
  }
}

/** The action in words: "run Test in its Commands dock". */
export function actionText(action: Action, commandName?: string | null): string {
  switch (action) {
    case 'run-command':
      return commandName != null
        ? `run "${commandName || '(no name)'}" in its Commands dock`
        : 'run a saved command - its command is gone';
    case 'notify':
      return 'notify me';
    case 'send-ci-log':
      return "send the failed jobs' logs to its agent";
  }
}
