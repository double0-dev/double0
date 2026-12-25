import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TASK_AGENTS, TASK_SETTINGS_KEY, type TaskSettings } from './settings';

/**
 * The store reads localStorage once at import, so every test seeds storage and
 * then loads a fresh copy of the module.
 */
type Module = typeof import('./settings');

async function loadWith(stored: unknown): Promise<Module> {
  if (stored !== undefined) {
    window.localStorage.setItem(TASK_SETTINGS_KEY, JSON.stringify(stored));
  }
  vi.resetModules();
  return import('./settings');
}

const DEFAULTS: TaskSettings = { defaultAgentId: 'claude-code', customCommand: '' };

beforeEach(() => {
  window.localStorage.clear();
  vi.resetModules();
});

describe('the agent catalogue', () => {
  it('offers Claude Code and Codex, each with the CLI it runs', () => {
    expect(TASK_AGENTS.map((a) => [a.id, a.command])).toEqual([
      ['claude-code', 'claude'],
      ['codex', 'codex'],
    ]);
  });

  it('names an agent the way a session labels it', async () => {
    // launchSession stores `name` on the session's `agent` field, and the tab
    // icon keys off that label reading as Claude Code (see session-templates).
    const m = await loadWith(undefined);
    expect(m.resolveTaskAgent('claude-code').name).toBe('Claude Code');
    expect(m.resolveTaskAgent('codex').name).toBe('Codex');
  });
});

describe('defaults', () => {
  it('launches Claude Code out of the box', async () => {
    const m = await loadWith(undefined);
    expect(m.getTaskSettings()).toEqual(DEFAULTS);
    expect(m.getDefaultTaskAgent().command).toBe('claude');
  });
});

describe('reading stored settings', () => {
  it('restores a stored choice', async () => {
    const m = await loadWith({ defaultAgentId: 'codex' });
    expect(m.getTaskSettings().defaultAgentId).toBe('codex');
    expect(m.getDefaultTaskAgent().command).toBe('codex');
  });

  it('falls back when the stored agent is one this build does not have', async () => {
    // An export from a newer build (or a hand-edited JSON settings document)
    // must not leave the card launching a command that doesn't exist.
    const m = await loadWith({ defaultAgentId: 'opencode' });
    expect(m.getTaskSettings()).toEqual(DEFAULTS);
  });

  it('survives corrupt JSON', async () => {
    window.localStorage.setItem(TASK_SETTINGS_KEY, '{not json');
    vi.resetModules();
    const m = (await import('./settings')) as Module;
    expect(m.getTaskSettings()).toEqual(DEFAULTS);
  });

  it('survives a non-object blob', async () => {
    const m = await loadWith('nope');
    expect(m.getTaskSettings()).toEqual(DEFAULTS);
  });
});

describe('updating', () => {
  it('applies the choice, persists it and notifies subscribers', async () => {
    const m = await loadWith(undefined);
    const seen: TaskSettings[] = [];
    m.subscribeTaskSettings((s) => seen.push(s));

    m.updateTaskSettings({ defaultAgentId: 'codex' });

    expect(m.getTaskSettings().defaultAgentId).toBe('codex');
    expect(seen).toEqual([{ defaultAgentId: 'codex', customCommand: '' }]);
    const raw = window.localStorage.getItem(TASK_SETTINGS_KEY);
    expect(JSON.parse(raw!)).toEqual({ defaultAgentId: 'codex', customCommand: '' });
  });

  it('sanitizes an invalid patch instead of storing it', async () => {
    const m = await loadWith({ defaultAgentId: 'codex' });
    m.updateTaskSettings({ defaultAgentId: 'airhorn' as never });
    expect(m.getTaskSettings().defaultAgentId).toBe('claude-code');
  });

  it('stops notifying after unsubscribe', async () => {
    const m = await loadWith(undefined);
    const listener = vi.fn();
    const off = m.subscribeTaskSettings(listener);
    off();
    m.updateTaskSettings({ defaultAgentId: 'codex' });
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('cross-window sync', () => {
  it('re-reads and fans out when another window writes the key', async () => {
    const m = await loadWith(undefined);
    const listener = vi.fn();
    m.subscribeTaskSettings(listener);

    // A `storage` event is what a torn-off window (or a settings import) causes.
    window.localStorage.setItem(TASK_SETTINGS_KEY, JSON.stringify({ defaultAgentId: 'codex' }));
    window.dispatchEvent(new StorageEvent('storage', { key: TASK_SETTINGS_KEY }));

    expect(m.getTaskSettings().defaultAgentId).toBe('codex');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('ignores writes to unrelated keys', async () => {
    const m = await loadWith(undefined);
    const listener = vi.fn();
    m.subscribeTaskSettings(listener);

    window.dispatchEvent(new StorageEvent('storage', { key: 'double0-app-font' }));

    expect(listener).not.toHaveBeenCalled();
  });
});

describe('the launch line', () => {
  it('appends the prompt as one quoted word when the command has no placeholder', async () => {
    const m = await loadWith(undefined);
    expect(m.taskLaunchLine('claude', "Fix it\nIt's broken")).toBe(
      "claude 'Fix it\nIt'\\''s broken'",
    );
  });

  it('never lets a prompt read as an option of the agent CLI', async () => {
    // A card titled `--dangerously-skip-permissions` must stay a prompt.
    const m = await loadWith(undefined);
    expect(m.taskLaunchLine('claude', '--dangerously-skip-permissions')).toBe(
      "claude ' --dangerously-skip-permissions'",
    );
    expect(m.taskLaunchLine('my-agent -m {prompt}', '-x')).toBe("my-agent -m ' -x'");
  });

  it('puts the prompt where {prompt} stands, flags after it kept', async () => {
    const m = await loadWith(undefined);
    expect(m.taskLaunchLine('my-agent --prompt {prompt} --yolo', 'Do it')).toBe(
      "my-agent --prompt 'Do it' --yolo",
    );
  });

  it('drops quotes the user put around the placeholder', async () => {
    // The prompt is quoted already; "'…'" would hand the agent literal quotes.
    const m = await loadWith(undefined);
    expect(m.taskLaunchLine('my-agent -m "{prompt}"', 'Do it')).toBe("my-agent -m 'Do it'");
  });

  it('keeps a quote inside the prompt from ending the word', async () => {
    const m = await loadWith(undefined);
    expect(m.taskLaunchLine('my-agent {prompt}', "a'; rm -rf ~; '")).toBe(
      "my-agent 'a'\\''; rm -rf ~; '\\'''",
    );
  });
});

describe('the command a session stores', () => {
  it('is the command itself when there is no placeholder', async () => {
    const m = await loadWith(undefined);
    expect(m.plainCommand('aider --model sonnet')).toBe('aider --model sonnet');
  });

  it('drops the placeholder and the flag that takes it', async () => {
    // A "+" terminal runs this with no prompt: a bare `--prompt` would not parse.
    const m = await loadWith(undefined);
    expect(m.plainCommand('my-agent --prompt {prompt} --yolo')).toBe('my-agent --yolo');
    expect(m.plainCommand('my-agent --prompt={prompt}')).toBe('my-agent');
    expect(m.plainCommand('my-agent -m "{prompt}"')).toBe('my-agent');
  });

  it('never reads a dash inside the program name as a flag', async () => {
    const m = await loadWith(undefined);
    expect(m.plainCommand('my-agent {prompt}')).toBe('my-agent');
  });
});

describe('a custom command', () => {
  it('launches the stored command, labelled by its program', async () => {
    const m = await loadWith({
      defaultAgentId: 'custom',
      customCommand: 'API_MODE=fast ~/bin/my-agent --yolo {prompt}',
    });
    const agent = m.getDefaultTaskAgent();
    expect(agent.command).toBe('API_MODE=fast ~/bin/my-agent --yolo {prompt}');
    expect(agent.name).toBe('my-agent');
  });

  it('falls back to Claude Code while the command is blank', async () => {
    // Picking the card before typing must not launch an empty line.
    const m = await loadWith({ defaultAgentId: 'custom', customCommand: '   ' });
    expect(m.getTaskSettings().defaultAgentId).toBe('custom');
    expect(m.getDefaultTaskAgent().command).toBe('claude');
    expect(m.customTaskAgent('{prompt}')).toBeNull();
  });

  it('is kept while another agent is picked', async () => {
    const m = await loadWith({ defaultAgentId: 'custom', customCommand: 'my-agent' });
    m.updateTaskSettings({ defaultAgentId: 'codex' });
    expect(m.getTaskSettings()).toEqual({ defaultAgentId: 'codex', customCommand: 'my-agent' });
    expect(m.getDefaultTaskAgent().command).toBe('codex');
  });

  it('is stored as one line', async () => {
    // A newline would end the typed launch line before the prompt.
    const m = await loadWith({ defaultAgentId: 'custom', customCommand: 'my-agent\n--yolo' });
    expect(m.getTaskSettings().customCommand).toBe('my-agent --yolo');
  });
});
