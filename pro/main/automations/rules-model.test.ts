import { describe, expect, it } from 'vitest';
import {
  ALLOWED_ACTIONS,
  actionText,
  readRule,
  ruleProblem,
  rulesFor,
  triggerText,
  type RuleRow,
} from './rules-model';

// What a rule may say: a fixed set of triggers and actions,
// only the pairs safe with nobody watching, and a row main cannot read does
// nothing.

const row = (over: Partial<RuleRow> = {}): RuleRow => ({
  id: 'r1',
  projectId: 'p1',
  trigger: 'session-finished',
  action: 'notify',
  enabled: true,
  ...over,
});

describe('the rules a project may hold', () => {
  it('allows only the safe pairs', () => {
    expect(ALLOWED_ACTIONS).toEqual({
      'session-finished': ['run-command', 'notify'],
      'session-waiting': ['notify'],
      'pipeline-failed': ['send-ci-log', 'notify'],
    });
    // A CI log goes only where a CI run failed; a command never runs on a wait.
    expect(ruleProblem(row({ action: 'send-ci-log' }))).toMatch(/cannot follow/);
    expect(
      ruleProblem(
        row({ trigger: 'session-waiting', action: 'run-command', commandId: 'c1', minutes: 5 }),
      ),
    ).toMatch(/cannot follow/);
  });

  it('reads nothing it does not know: another version or an edited database does nothing', () => {
    expect(readRule(row({ trigger: 'session-started' }))).toBeNull();
    expect(readRule(row({ action: 'run-text' }))).toBeNull();
    expect(readRule(row({ action: 'run-command' }))).toBeNull();
    expect(readRule(row({ trigger: 'session-waiting', minutes: 0 }))).toBeNull();
    expect(readRule(row({ trigger: 'session-waiting', minutes: 241 }))).toBeNull();
    expect(readRule(row({ trigger: 'session-waiting', minutes: 1.5 }))).toBeNull();
    expect(readRule(row({ trigger: 'session-waiting', minutes: 10 }))).toMatchObject({
      minutes: 10,
      commandId: null,
    });
  });

  it('fires only enabled rules of the trigger, in order', () => {
    const rules = rulesFor('session-finished', [
      row({ id: 'a' }),
      row({ id: 'b', enabled: false }),
      row({ id: 'c', trigger: 'pipeline-failed' }),
      row({ id: 'd', action: 'run-command', commandId: 'c1' }),
      row({ id: 'e', action: 'bogus' }),
    ]);
    expect(rules.map((r) => r.id)).toEqual(['a', 'd']);
  });

  it('says what a rule does', () => {
    expect(triggerText('session-waiting', 15)).toBe('When a session has waited for you 15 minutes');
    expect(actionText('run-command', 'Test')).toBe('run "Test" in its Commands dock');
    expect(actionText('run-command', null)).toMatch(/gone/);
  });
});
