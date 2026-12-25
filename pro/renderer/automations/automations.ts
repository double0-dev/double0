import { LOCAL_OWNER } from '@renderer/lib/local-user';
import { projectAutomationsCollection, type ProjectAutomation } from '../db/collections';
import {
  ALLOWED_ACTIONS,
  actionText,
  readRule,
  triggerText,
  DEFAULT_WAIT_MINUTES,
  MAX_RULES_PER_PROJECT,
  ruleProblem,
  type Action,
  type Trigger,
} from '../../main/automations/rules-model';

/**
 * The user's automations: the
 * editor's writes. Rules are written here, in Settings, and nowhere else -
 * no `d0` verb creates, changes or turns one on, so an agent cannot set up
 * work that later runs with nobody watching. Main reads the rows and checks
 * them again (rules-model.ts) before one runs.
 */

/** A rule the editor is about to add. */
export type RuleDraft = {
  trigger: Trigger;
  action: Action;
  commandId: string | null;
  minutes: number | null;
};

export const emptyDraft = (): RuleDraft => ({
  trigger: 'session-finished',
  action: ALLOWED_ACTIONS['session-finished'][0],
  commandId: null,
  minutes: null,
});

/** A draft with its trigger changed: the action falls back to one that trigger allows. */
export function withTrigger(draft: RuleDraft, trigger: Trigger): RuleDraft {
  const allowed = ALLOWED_ACTIONS[trigger];
  return {
    ...draft,
    trigger,
    action: allowed.includes(draft.action) ? draft.action : allowed[0],
    minutes: trigger === 'session-waiting' ? (draft.minutes ?? DEFAULT_WAIT_MINUTES) : null,
  };
}

/** Why the draft cannot be added, or null. */
export function draftProblem(draft: RuleDraft, rulesInProject: number): string | null {
  if (rulesInProject >= MAX_RULES_PER_PROJECT)
    return `A project holds ${MAX_RULES_PER_PROJECT} rules at most.`;
  const problem = ruleProblem({
    id: '',
    projectId: '',
    enabled: true,
    trigger: draft.trigger,
    action: draft.action,
    commandId: draft.commandId,
    minutes: draft.minutes,
  });
  if (!problem) return null;
  return problem === 'it names no command'
    ? 'Pick a saved command.'
    : `The rule cannot run: ${problem}.`;
}

export function addRule(projectId: string, draft: RuleDraft, sortOrder: number): void {
  const now = new Date();
  projectAutomationsCollection.insert({
    id: crypto.randomUUID(),
    projectId,
    trigger: draft.trigger,
    action: draft.action,
    commandId: draft.action === 'run-command' ? draft.commandId : null,
    minutes: draft.trigger === 'session-waiting' ? draft.minutes : null,
    enabled: true,
    sortOrder,
    ownerId: LOCAL_OWNER,
    createdAt: now,
    updatedAt: now,
  });
}

export function setRuleEnabled(rule: ProjectAutomation, enabled: boolean): void {
  projectAutomationsCollection.update(rule.id, (draft) => {
    draft.enabled = enabled;
    draft.updatedAt = new Date();
  });
}

export function removeRule(rule: ProjectAutomation): void {
  projectAutomationsCollection.delete(rule.id);
}

/** One rule's line: "When a session finishes a turn, run "Test" in its Commands dock." */
export function ruleSentence(
  rule: Pick<ProjectAutomation, 'trigger' | 'action' | 'minutes' | 'commandId'>,
  commandName: string | null,
): string {
  const read = readRule({ ...rule, id: '', projectId: '', enabled: true });
  if (!read) return `${rule.trigger} - ${rule.action}`;
  return `${triggerText(read.trigger, read.minutes)}, ${actionText(read.action, commandName)}.`;
}
