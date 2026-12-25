import { describe, expect, it } from 'vitest';
import {
  createAutomationEngine,
  KICK_START_MS,
  KICK_TAIL_MS,
  RATE_PER_HOUR,
  type PipelineLite,
} from './engine';
import type { RuleRow } from './rules-model';

// The engine over fake row changes and a held clock:
// one firing per transition, the waiting clock, CI failures as news
// only, and the loop guards - the hour's cap and a rule never firing from a
// turn its own send started.

const P = 'p1';
const S = 's1';
const MIN = 60_000;

const finishedRule: RuleRow = {
  id: 'fin',
  projectId: P,
  trigger: 'session-finished',
  action: 'notify',
  enabled: true,
};
const waitRule = (minutes: number, id = 'wait'): RuleRow => ({
  id,
  projectId: P,
  trigger: 'session-waiting',
  action: 'notify',
  minutes,
  enabled: true,
});
const ciRule: RuleRow = {
  id: 'ci',
  projectId: P,
  trigger: 'pipeline-failed',
  action: 'send-ci-log',
  enabled: true,
};
const row = (status: string, id = S) => ({ id, projectId: P, status });
const pipe = (id: string, status: string, createdAt = 0): PipelineLite => ({
  id,
  number: id,
  ref: 'fix-login',
  sha: 'abc',
  status,
  createdAt: new Date(createdAt).toISOString(),
});

describe('session events', () => {
  it('fires once when a turn ends - never on the first sight, a rename or a wait', () => {
    const e = createAutomationEngine();
    // The first sight is a baseline, even of a session that just stopped.
    expect(e.onSession(row('idle'), [finishedRule], 0)).toEqual([]);
    expect(e.onSession(row('active'), [finishedRule], 1)).toEqual([]);
    expect(e.onSession(row('active'), [finishedRule], 2)).toEqual([]);
    const fired = e.onSession(row('finished'), [finishedRule], 3);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({
      sessionId: S,
      projectId: P,
      cause: { kind: 'finished' },
      at: 3,
    });
    // The same status written again (the label changed): no second firing.
    expect(e.onSession(row('finished'), [finishedRule], 4)).toEqual([]);
    // Waiting is not the end of a turn, nor is idle after waiting.
    e.onSession(row('active'), [finishedRule], 5);
    expect(e.onSession(row('needs-input'), [finishedRule], 6)).toEqual([]);
    expect(e.onSession(row('idle'), [finishedRule], 7)).toEqual([]);
    // Archiving fires nothing.
    e.onSession(row('active'), [finishedRule], 8);
    expect(e.onSession(row('archived'), [finishedRule], 9)).toEqual([]);
  });

  it('takes the seeded statuses as the baseline', () => {
    const e = createAutomationEngine();
    e.seed([row('active')], 0);
    expect(e.onSession(row('idle'), [finishedRule], 1)).toHaveLength(1);
  });

  it('fires a waiting rule once per wait, after its minutes, and not when the wait ended', () => {
    const e = createAutomationEngine();
    e.seed([row('active')], 0);
    const rules = () => [waitRule(10), waitRule(30, 'long')];
    e.onSession(row('needs-input'), [], 0);
    expect(e.waitingProjects()).toEqual([P]);
    expect(e.tick(rules, 9 * MIN)).toEqual([]);
    const at10 = e.tick(rules, 10 * MIN);
    expect(at10.map((f) => f.rule.id)).toEqual(['wait']);
    expect(at10[0].cause).toEqual({ kind: 'waiting', minutes: 10 });
    expect(e.tick(rules, 20 * MIN)).toEqual([]);
    // The user answered: the long rule never fires for this wait.
    e.onSession(row('active'), [], 25 * MIN);
    expect(e.tick(rules, 40 * MIN)).toEqual([]);
    expect(e.waitingProjects()).toEqual([]);
    // A new wait starts the clock again.
    e.onSession(row('needs-input'), [], 50 * MIN);
    expect(e.tick(rules, 60 * MIN).map((f) => f.rule.id)).toEqual(['wait']);
  });
});

describe('CI results', () => {
  it('reads the first snapshot as a baseline and fires each failure once', () => {
    const e = createAutomationEngine();
    expect(e.newFailures('/w', [pipe('1', 'failed'), pipe('2', 'running')], 0)).toEqual([]);
    expect(
      e.newFailures('/w', [pipe('1', 'failed'), pipe('2', 'failed')], 0).map((p) => p.id),
    ).toEqual(['2']);
    expect(e.newFailures('/w', [pipe('1', 'failed'), pipe('2', 'failed')], 0)).toEqual([]);
    // A run that failed between two snapshots counts; one past the page keeps its status.
    expect(e.newFailures('/w', [pipe('3', 'failed')], 0).map((p) => p.id)).toEqual(['3']);
    expect(e.newFailures('/w', [pipe('1', 'failed'), pipe('3', 'failed')], 0)).toEqual([]);
    // A retry that fails again counts again.
    e.newFailures('/w', [pipe('3', 'running')], 0);
    expect(e.newFailures('/w', [pipe('3', 'failed')], 0).map((p) => p.id)).toEqual(['3']);
  });
});

describe('the loop guards', () => {
  it(`admits ${RATE_PER_HOUR} firings an hour per rule and session`, () => {
    const e = createAutomationEngine();
    e.seed([row('active'), row('active', 's2')], 0);
    let t = 0;
    const end = (id = S) => {
      e.onSession(row('active', id), [finishedRule], (t += 1));
      return e.onSession(row('idle', id), [finishedRule], (t += 1))[0];
    };
    for (let i = 0; i < RATE_PER_HOUR; i++) expect(e.admit(end(), t)).toBe('ok');
    expect(e.admit(end(), t)).toBe('rate');
    // Another session has its own count.
    expect(e.admit(end('s2'), t)).toBe('ok');
    // An hour after the first, one more.
    expect(e.admit(end(), 60 * MIN + 2)).toBe('ok');
  });

  it("carries the hour's count over a restart from the log", () => {
    const e = createAutomationEngine();
    e.seedFired([1, 2, 3].map((at) => ({ ruleId: 'fin', sessionId: S, at })));
    e.seed([row('active')], 0);
    expect(e.admit(e.onSession(row('idle'), [finishedRule], 10)[0], 10)).toBe('rate');
  });

  it('never fires a rule from the turn its own send started', () => {
    const e = createAutomationEngine();
    e.seed([row('idle')], 0);
    e.newFailures('/w', [], 0);
    const fail = (id: string, createdAt: number) => {
      const [p] = e.newFailures('/w', [pipe(id, 'failed', createdAt)], 0);
      return e.pipelineFirings({ id: S, projectId: P }, p, [ciRule])[0];
    };
    // The rule sends a CI log at t=1000: the agent works on it.
    expect(e.admit(fail('1', 500), 1000)).toBe('ok');
    e.noteKick('ci', S, 1000);
    e.onSession(row('active'), [], 2000);
    // The agent's fix pushed while it worked: that run fails - back to the user, not the agent.
    expect(e.admit(fail('2', 3000), 4000)).toBe('loop');
    e.onSession(row('idle'), [], 5000);
    // Created a little after the turn (the push was its last step): still that turn's.
    expect(e.admit(fail('3', 5000 + KICK_TAIL_MS), 6000)).toBe('loop');
    // A run created well after the turn is new work: the rule may fire.
    expect(e.admit(fail('4', 5000 + KICK_TAIL_MS + 1), 7000)).toBe('ok');
  });

  it('stops guarding a send the agent never took up', () => {
    const e = createAutomationEngine();
    e.seed([row('idle')], 0);
    e.newFailures('/w', [], 0);
    e.noteKick('ci', S, 0);
    const [p] = e.newFailures('/w', [pipe('9', 'failed', KICK_START_MS + KICK_TAIL_MS + 1)], 0);
    const f = e.pipelineFirings({ id: S, projectId: P }, p, [ciRule])[0];
    expect(e.admit(f, KICK_START_MS + KICK_TAIL_MS + 2)).toBe('ok');
  });
});

describe('what is no event', () => {
  // A reboot or Stop all leaves sessions the database calls working; main's
  // sweep sets them idle. That is a reset, not a turn the agent finished.
  it('a sweep reset is no event', () => {
    const e = createAutomationEngine();
    e.seed([row('active')], 0);
    e.rebase(row('idle'), 1);
    expect(e.statusOf(S)).toBe('idle');
    // The next real turn still fires.
    e.onSession(row('active'), [finishedRule], 2);
    expect(e.onSession(row('idle'), [finishedRule], 3)).toHaveLength(1);
  });

  it('a failure that ended over an hour ago is old news, whatever the feed missed', () => {
    const e = createAutomationEngine();
    e.newFailures('/w', [], 0);
    const old = { ...pipe('5', 'failed', 0), durationSec: 60 };
    expect(e.newFailures('/w', [old], 60 * MIN + 61_000)).toEqual([]);
    const fresh = { ...pipe('6', 'failed', 60 * MIN), durationSec: 60 };
    expect(e.newFailures('/w', [fresh], 61 * MIN + 30_000).map((p) => p.id)).toEqual(['6']);
  });
});
