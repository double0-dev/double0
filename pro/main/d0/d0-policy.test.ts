import { describe, expect, it } from 'vitest';
import { agentToolsOf, policyFor } from './d0-policy';
import { namespaceOf, type D0Namespace } from './d0-registry';

// The per-project switches: read in main per request,
// so a switch turned off applies to terminals already running.

const commands = namespaceOf('commands') as D0Namespace;
const browser = namespaceOf('browser') as D0Namespace;

describe('agentToolsOf', () => {
  it('reads a missing row as the defaults: everything on but starting sessions', () => {
    expect(agentToolsOf(null)).toEqual({
      commands: true,
      workspace: true,
      tasks: true,
      sessions: false,
      // `d0 device`: on by default, like the workspace verbs.
      devices: true,
    });
  });

  it('takes the stored switches, and the default for a missing or null one', () => {
    expect(agentToolsOf({ commands: false, sessions: true, tasks: null, devices: false })).toEqual({
      commands: false,
      workspace: true,
      tasks: true,
      sessions: true,
      devices: false,
    });
  });
});

describe('policyFor', () => {
  it('allows a namespace whose switch is on (the default)', () => {
    expect(policyFor(commands, null)).toEqual({ ok: true });
    expect(policyFor(commands, { commands: true })).toEqual({ ok: true });
  });

  it('refuses with a line naming the switch where the user turns it back on', () => {
    expect(policyFor(commands, { commands: false })).toEqual({
      ok: false,
      line: "agents may not use d0 commands in this session's project (double0 Settings › Agent tools › Run commands)",
    });
  });

  it('leaves the browser to its own switch (read in the window)', () => {
    expect(policyFor(browser, { commands: false, workspace: false })).toEqual({ ok: true });
  });

  it('never lets one switch open another namespace', () => {
    const tasks: D0Namespace = { ...commands, name: 'tasks', switch: 'tasks' };
    expect(policyFor(tasks, { commands: true, tasks: false }).ok).toBe(false);
    const sessions: D0Namespace = { ...commands, name: 'session', switch: 'sessions' };
    expect(policyFor(sessions, null).ok).toBe(false);
  });
});
