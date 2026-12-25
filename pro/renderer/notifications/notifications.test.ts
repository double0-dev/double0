import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationSettings } from './settings';

/**
 * Which channels a status transition fires - the OS notification and the sound
 * each have their own toggle per alert (needs input / finished), and a toggle
 * for one alert must never leak into the other.
 */

const { settings, notifyShow, oscillators, question, watched, activity } = vi.hoisted(() => ({
  settings: {} as NotificationSettings,
  notifyShow: vi.fn<(id: string, title: string, body: string) => Promise<{ error?: string }>>(
    async () => ({}),
  ),
  /** One entry per synthesized tone - non-empty means a sound played. */
  oscillators: [] as unknown[],
  question: { current: null as { question: string } | null },
  /** Whether the session counts as on screen in a focused window. */
  watched: { value: false },
  /** What the session's agent was doing when it blocked (session/activity). */
  activity: {
    current: null as null | {
      turnOpen: boolean;
      current: { tool: string; arg: string | null } | null;
      editedFiles: string[];
      commands: number;
      waiting: string | null;
    },
  },
}));

vi.mock('./settings', () => ({
  getNotificationSettings: () => settings,
}));
vi.mock('@renderer/lib/collections', () => ({
  agentSessionsCollection: { get: (id: string) => ({ id, label: 'Fix flaky tests' }) },
}));
vi.mock('@renderer/lib/session/questions', () => ({
  getSessionQuestion: () => question.current,
}));
vi.mock('@renderer/lib/session/activity', () => ({
  getSessionActivity: () => activity.current,
}));
vi.mock('@renderer/lib/session/attention', () => ({
  isSessionWatched: () => watched.value,
}));

/** Minimal Web Audio stand-in: jsdom has none, and the real one would only
 * swallow the call. Counting oscillators is how we observe "a sound played". */
class FakeAudioContext {
  state = 'running';
  currentTime = 0;
  destination = {};
  createOscillator() {
    const osc = {
      type: 'sine',
      frequency: { value: 0 },
      connect: () => osc,
      start: () => undefined,
      stop: () => undefined,
    };
    oscillators.push(osc);
    return osc;
  }
  createGain() {
    const gain = {
      gain: { setValueAtTime: () => undefined, exponentialRampToValueAtTime: () => undefined },
      connect: () => gain,
    };
    return gain;
  }
}

const ALL_ON: NotificationSettings = {
  enabled: true,
  soundEnabled: true,
  sound: 'chime',
  finishedNotificationEnabled: true,
  finishedSoundEnabled: true,
  finishedSound: 'marimba',
};

let nextId = 0;
/** A fresh session per test sidesteps the per-session alert cooldown. */
function sessionId(): string {
  return `session-${++nextId}`;
}

async function load() {
  vi.resetModules();
  return import('./notifications');
}

beforeEach(() => {
  Object.assign(settings, ALL_ON);
  notifyShow.mockClear();
  oscillators.length = 0;
  question.current = null;
  activity.current = null;
  watched.value = false;
  vi.stubGlobal('AudioContext', FakeAudioContext);
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      notify: {
        show: notifyShow,
        onClicked: () => () => undefined,
        openSystemSettings: async () => ({}),
      },
    },
  });
});

describe('a session finishing while the user is away (active → finished)', () => {
  it('pops an OS notification and plays the finished sound', async () => {
    const m = await load();
    const id = sessionId();
    m.signalStatusChange(id, 'active', 'finished');
    expect(notifyShow).toHaveBeenCalledWith(
      id,
      'Fix flaky tests',
      'Finished - waiting for your reply',
    );
    expect(oscillators.length).toBeGreaterThan(0);
  });

  it('stays sound-only when the finished notification is off', async () => {
    settings.finishedNotificationEnabled = false;
    const m = await load();
    m.signalStatusChange(sessionId(), 'active', 'finished');
    expect(notifyShow).not.toHaveBeenCalled();
    expect(oscillators.length).toBeGreaterThan(0);
  });

  it('is silent with both finished toggles off', async () => {
    settings.finishedNotificationEnabled = false;
    settings.finishedSoundEnabled = false;
    const m = await load();
    m.signalStatusChange(sessionId(), 'active', 'finished');
    expect(notifyShow).not.toHaveBeenCalled();
    expect(oscillators).toHaveLength(0);
  });

  it('ignores the needs-input toggles', async () => {
    // Turning off needs-input alerts must not mute the finished alert (and the
    // other way round - see the needs-input block below).
    settings.enabled = false;
    settings.soundEnabled = false;
    const m = await load();
    m.signalStatusChange(sessionId(), 'active', 'finished');
    expect(notifyShow).toHaveBeenCalledTimes(1);
    expect(oscillators.length).toBeGreaterThan(0);
  });

  it('also counts a session that was waiting on input and then finished', async () => {
    const m = await load();
    m.signalStatusChange(sessionId(), 'needs-input', 'finished');
    expect(notifyShow).toHaveBeenCalledTimes(1);
  });
});

describe('a session needing input', () => {
  it('uses the needs-input toggles, not the finished ones', async () => {
    settings.enabled = false;
    settings.soundEnabled = false;
    const m = await load();
    m.signalStatusChange(sessionId(), 'active', 'needs-input');
    expect(notifyShow).not.toHaveBeenCalled();
    expect(oscillators).toHaveLength(0);
  });

  it('says what the agent is asking when a question is known', async () => {
    question.current = { question: 'Overwrite the lockfile?' };
    const m = await load();
    const id = sessionId();
    m.signalStatusChange(id, 'active', 'needs-input');
    expect(notifyShow).toHaveBeenCalledWith(id, 'Fix flaky tests', 'Overwrite the lockfile?');
  });

  it('says what the agent wants to do when the pending tool is known', async () => {
    // PreToolUse fires before the permission dialog, so the tool it wants
    // approval for is in the activity store by the time the status flips.
    activity.current = {
      turnOpen: true,
      current: { tool: 'Bash', arg: 'pnpm db:migrate' },
      editedFiles: [],
      commands: 0,
      waiting: null,
    };
    const m = await load();
    const id = sessionId();
    m.signalStatusChange(id, 'active', 'needs-input');
    expect(notifyShow).toHaveBeenCalledWith(id, 'Fix flaky tests', 'Wants to run pnpm db:migrate');
  });

  it('falls back to a generic line without one', async () => {
    const m = await load();
    const id = sessionId();
    m.signalStatusChange(id, 'active', 'needs-input');
    expect(notifyShow).toHaveBeenCalledWith(id, 'Fix flaky tests', 'Waiting for your input');
  });
});

describe('transitions that are not alerts', () => {
  it.each([
    ['idle', 'active'],
    ['idle', 'idle'],
    ['active', 'active'],
    ['needs-input', 'active'],
    // A watched stop lands straight on idle (session/status stopTarget) - the
    // user saw it end, so there is nothing to announce.
    ['active', 'idle'],
    ['needs-input', 'idle'],
    // The user opening a finished session clears the mark silently.
    ['finished', 'idle'],
    // The ready marker's quiet correction writes without signalling at all,
    // but a stray finished → active resume is not an alert either.
    ['finished', 'active'],
  ] as const)('%s → %s fires nothing', async (prev, next) => {
    const m = await load();
    m.signalStatusChange(sessionId(), prev, next);
    expect(notifyShow).not.toHaveBeenCalled();
    expect(oscillators).toHaveLength(0);
  });
});

describe('the session on screen', () => {
  it('is not alerted about while watched (on screen in a focused window)', async () => {
    watched.value = true;
    const m = await load();
    m.signalStatusChange(sessionId(), 'active', 'needs-input');
    expect(notifyShow).not.toHaveBeenCalled();
    expect(oscillators).toHaveLength(0);
  });

  it('is alerted about when not watched', async () => {
    watched.value = false;
    const m = await load();
    m.signalStatusChange(sessionId(), 'active', 'needs-input');
    expect(notifyShow).toHaveBeenCalledTimes(1);
  });
});

describe("an agent's own word (d0 notify)", () => {
  const from = { agent: 'Claude Code' };

  it("raises a notification marked as the agent's, its words quoted, with its sound", async () => {
    const m = await load();
    const id = sessionId();
    expect(m.signalAgentNotice(id, 'Build is green', from)).toBe('shown');
    expect(notifyShow).toHaveBeenLastCalledWith(
      id,
      'Claude Code says - Fix flaky tests',
      '\u201cBuild is green\u201d',
    );
    expect(oscillators.length).toBeGreaterThan(0);
    const other = sessionId();
    m.signalAgentNotice(other, 'Done', { ...from, hostLabel: 'build-box' });
    expect(notifyShow).toHaveBeenLastCalledWith(
      other,
      'Claude Code says - Fix flaky tests on build-box',
      '\u201cDone\u201d',
    );
  });

  // An agent writing double0's own phrasing must still read as the agent.
  it('never reads as a built-in alert, whatever the text', async () => {
    const m = await load();
    const id = sessionId();
    m.signalAgentNotice(id, 'Waiting for your input', from);
    const [, title, body] = notifyShow.mock.calls[0];
    expect(title).not.toBe('Fix flaky tests');
    expect(body).not.toBe('Waiting for your input');
  });

  it('follows the needs-input switches: off is off, sound alone stays sound', async () => {
    const m = await load();
    Object.assign(settings, { enabled: false, soundEnabled: false });
    expect(m.signalAgentNotice(sessionId(), 'x', from)).toBe('off');
    Object.assign(settings, { enabled: false, soundEnabled: true });
    expect(m.signalAgentNotice(sessionId(), 'x', from)).toBe('off');
    expect(notifyShow).not.toHaveBeenCalled();
    expect(oscillators.length).toBeGreaterThan(0);
  });

  it('leaves the watched session alone, and keeps a cooldown apart from status alerts', async () => {
    const m = await load();
    const id = sessionId();
    watched.value = true;
    expect(m.signalAgentNotice(id, 'x', from)).toBe('watched');
    watched.value = false;
    expect(m.signalAgentNotice(id, 'x', from)).toBe('shown');
    expect(m.signalAgentNotice(id, 'again', from)).toBe('cooldown');
    // A status alert right after still goes out: an agent's notices never hush it.
    m.signalStatusChange(id, 'active', 'needs-input');
    expect(notifyShow).toHaveBeenCalledTimes(2);
    // And a status alert does not hush the agent's next notice either.
    const other = sessionId();
    m.signalStatusChange(other, 'active', 'needs-input');
    expect(m.signalAgentNotice(other, 'x', from)).toBe('shown');
  });
});

describe("a rule's notice (automations)", () => {
  it("titles the session and says double0's words, with its sound", async () => {
    const m = await load();
    const id = sessionId();
    expect(m.signalRuleNotice(id, 'Has waited for you 10 minutes')).toBe('shown');
    expect(notifyShow).toHaveBeenLastCalledWith(
      id,
      'Fix flaky tests',
      'Has waited for you 10 minutes',
    );
    expect(oscillators.length).toBeGreaterThan(0);
  });

  it('follows the switches, leaves the watched session alone, and keeps its own cooldown', async () => {
    const m = await load();
    const id = sessionId();
    watched.value = true;
    expect(m.signalRuleNotice(id, 'x')).toBe('watched');
    watched.value = false;
    expect(m.signalRuleNotice(id, 'x')).toBe('shown');
    expect(m.signalRuleNotice(id, 'again')).toBe('cooldown');
    // An agent's notice is not hushed by a rule's.
    expect(m.signalAgentNotice(id, 'x', { agent: 'Claude Code' })).toBe('shown');
    Object.assign(settings, { enabled: false, soundEnabled: false });
    expect(m.signalRuleNotice(sessionId(), 'x')).toBe('off');
    // Sound alone is not "off": the user heard it.
    Object.assign(settings, { enabled: false, soundEnabled: true });
    expect(m.signalRuleNotice(sessionId(), 'x')).toBe('sound');
  });
});
