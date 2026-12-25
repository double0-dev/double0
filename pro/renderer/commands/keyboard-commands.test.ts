import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  installRendererExtension,
  resetRendererExtensionForTest,
} from '@renderer/lib/extension/registry';
import type { RailTool, RendererExtension } from '@renderer/lib/extension/types';
import {
  comboEquals,
  commands,
  getDefaultCombo,
  getKeymap,
  isCommandListed,
  platformDefault,
  type CommandId,
  type CommandRunContext,
} from '@renderer/lib/settings/keyboard-shortcuts';
import type { Tab } from '@renderer/lib/workspace/layout';

const git = vi.hoisted(() => ({ pull: vi.fn(), push: vi.fn() }));
const commitFocus = vi.hoisted(() => vi.fn());
const togglePick = vi.hoisted(() => vi.fn());
vi.mock('../changes/git-context', () => ({ useGit: () => git }));
vi.mock('../changes/commit-focus', () => ({ requestCommitFocus: commitFocus }));
vi.mock('../browser/tabs', () => ({
  browserTab: (id: string) => (id === 'b1' ? { togglePick } : undefined),
}));

const { proCommands, PRO_COMMANDS } = await import('./keyboard-commands');

const tool = (id: string) => ({ id }) as RailTool;

/** The app's slots the commands look at. */
function installPro(extra: Partial<RendererExtension> = {}): void {
  installRendererExtension({
    railTools: ['overview', 'changes', 'pipelines', 'tasks'].map(tool),
    commands: proCommands,
    ...extra,
  });
}

afterEach(() => resetRendererExtensionForTest());

describe("Pro's keyboard commands", () => {
  beforeEach(() => installPro());

  // The rail's tools each own one ⌘-digit, numbered in the rail's reading order
  // with the Commands dock 8 - the numbering users learn, so a silent shuffle
  // (or a tool left without one) is a regression. The Overview came last and
  // takes ⌘9 rather than renumbering the others: the digits are muscle memory.
  it('bind every rail tool to its own ⌘-digit, Overview after Commands', () => {
    const railDigits: [CommandId, string][] = [
      ['toggle-projects', 'Digit1'],
      ['toggle-sessions', 'Digit2'],
      ['toggle-tasks', 'Digit3'],
      ['toggle-files', 'Digit4'],
      ['toggle-changes', 'Digit5'],
      ['toggle-pipelines', 'Digit6'],
      ['toggle-tabs', 'Digit7'],
      ['toggle-commands', 'Digit8'],
      ['toggle-overview', 'Digit9'],
    ];
    for (const [id, key] of railDigits) expect(getDefaultCombo(id)).toEqual({ mod: true, key });
    // …and they sit together, in that order, in the Settings list.
    const toggles = commands()
      .map((c) => c.id)
      .filter((id) => id.startsWith('toggle-'));
    expect(toggles).toEqual(railDigits.map(([id]) => id));
  });

  // Where the Settings list showed them before they moved out of core: the
  // browser keys after the tab keys, the git keys after the toggles.
  it('keep their places in the Settings list', () => {
    const ids = commands().map((c) => c.id);
    const after = (id: CommandId) => ids[ids.indexOf(id) + 1];
    expect(after('previous-tab')).toBe('new-browser-tab');
    expect(after('new-browser-tab')).toBe('browser-select-element');
    expect(ids.slice(ids.indexOf('toggle-overview'), ids.indexOf('toggle-overview') + 5)).toEqual([
      'toggle-overview',
      'pull',
      'push',
      'commit',
      'editor-save',
    ]);
  });

  it('leave pull/push unbound by default and bind commit', () => {
    expect(getDefaultCombo('pull')).toBeNull();
    expect(getDefaultCombo('push')).toBeNull();
    expect(getKeymap().commit).toEqual({ mod: true, key: 'Enter' });
  });

  it('give no two commands of the app the same default anywhere', () => {
    for (const platform of [
      { mac: true, linux: false },
      { mac: false, linux: false },
      { mac: false, linux: true },
    ]) {
      const bound = commands().flatMap((c) => {
        const combo = platformDefault(c, platform);
        return combo ? [{ id: c.id, combo }] : [];
      });
      for (let i = 0; i < bound.length; i++) {
        for (let j = i + 1; j < bound.length; j++) {
          expect(
            comboEquals(bound[i].combo, bound[j].combo),
            `${bound[i].id} / ${bound[j].id}`,
          ).toBe(false);
        }
      }
    }
  });

  // Off macOS these fire while a terminal has focus: a bare Ctrl+letter would
  // take a readline key from every shell.
  it('never take a bare Ctrl+letter off macOS', () => {
    for (const platform of [
      { mac: false, linux: false },
      { mac: false, linux: true },
    ]) {
      const bare = PRO_COMMANDS.filter((c) => {
        const combo = platformDefault(c, platform);
        return !!combo && combo.key.startsWith('Key') && !combo.shift && !combo.alt;
      });
      expect(bare.map((c) => c.id)).toEqual([]);
    }
  });
});

describe("Pro's keyboard commands - listing", () => {
  it("hide a tool's commands until its tool is registered", () => {
    installPro({ railTools: [] });
    const listed = (id: CommandId) => isCommandListed(commands().find((c) => c.id === id)!);
    expect(listed('toggle-overview')).toBe(false);
    expect(listed('toggle-pipelines')).toBe(false);
    expect(listed('commit')).toBe(false);
    // The dock and the browser keys follow their own slots.
    expect(listed('toggle-commands')).toBe(false);
    expect(listed('new-browser-tab')).toBe(false);
    installPro({
      bottomPanel: { Dock: () => null, requestRun: () => {}, usePaletteCommands: () => [] },
    });
    expect(listed('toggle-overview')).toBe(true);
    expect(listed('commit')).toBe(true);
    expect(listed('toggle-commands')).toBe(true);
  });
});

describe("Pro's keyboard commands - running", () => {
  const ctx = (over: Partial<CommandRunContext> = {}): CommandRunContext => ({
    activeTab: undefined,
    openOverlay: null,
    toggleTool: vi.fn(),
    toggleBottomPanel: vi.fn(),
    openPage: vi.fn(),
    ...over,
  });
  const run = proCommands.useRun();

  beforeEach(() => {
    git.pull.mockClear();
    git.push.mockClear();
    commitFocus.mockClear();
    togglePick.mockClear();
  });

  it('toggles each rail tool by its digit', () => {
    const c = ctx();
    for (const [id, toolId] of [
      ['toggle-tasks', 'tasks'],
      ['toggle-changes', 'changes'],
      ['toggle-pipelines', 'pipelines'],
      ['toggle-overview', 'overview'],
    ]) {
      run(id, c);
      expect(c.toggleTool).toHaveBeenLastCalledWith(toolId);
    }
    run('toggle-commands', c);
    expect(c.toggleBottomPanel).toHaveBeenCalledTimes(1);
  });

  it('pulls, pushes, and opens Changes on the commit box', () => {
    const closed = ctx();
    run('pull', closed);
    run('push', closed);
    expect(git.pull).toHaveBeenCalledTimes(1);
    expect(git.push).toHaveBeenCalledTimes(1);
    run('commit', closed);
    expect(closed.toggleTool).toHaveBeenCalledWith('changes');
    expect(commitFocus).toHaveBeenCalledTimes(1);
    // Already open: never toggled shut.
    const open = ctx({ openOverlay: 'changes' });
    run('commit', open);
    expect(open.toggleTool).not.toHaveBeenCalled();
    expect(commitFocus).toHaveBeenCalledTimes(2);
  });

  it('opens a new browser tab and picks an element only on a browser tab', () => {
    const c = ctx();
    run('new-browser-tab', c);
    expect(c.openPage).toHaveBeenCalledWith('');
    const terminal = { id: 't1', kind: 'terminal', title: 'Terminal' } as Tab;
    run('browser-select-element', ctx({ activeTab: terminal }));
    expect(togglePick).not.toHaveBeenCalled();
    const page = { id: 'b1', kind: 'browser', title: 'App', url: '' } as Tab;
    run('browser-select-element', ctx({ activeTab: page }));
    expect(togglePick).toHaveBeenCalledTimes(1);
  });
});
