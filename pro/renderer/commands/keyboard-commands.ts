import { railTool, rendererExtension } from '@renderer/lib/extension/registry';
import type {
  CommandId,
  ExtensionCommandDef,
  ExtensionCommands,
} from '@renderer/lib/settings/keyboard-shortcuts';
import { browserTab } from '../browser/tabs';
import { requestCommitFocus } from '../changes/commit-focus';
import { useGit } from '../changes/git-context';

/** Shown while its rail tool is registered (a test may install only some). */
const whileTool = (id: string) => (): boolean => railTool(id) !== undefined;

/**
 * Pro's keyboard commands: the
 * tool toggles, the browser keys and the git keys, placed in Settings ›
 * Keyboard shortcuts where they always sat. Their ids are stored in users'
 * rebindings - never rename one.
 */
export const PRO_COMMANDS: readonly ExtensionCommandDef[] = [
  // Browser tabs. ⌘⇧C is Select element
  // only while a browser tab is focused; on Win/Linux Ctrl+Shift+C is the
  // terminal's copy and Ctrl+Alt is AltGr, so it moves to Ctrl+Shift+E.
  {
    id: 'new-browser-tab',
    label: 'New browser tab',
    after: 'previous-tab',
    listed: () => rendererExtension().browser !== undefined,
    defaultCombo: { mod: true, shift: true, key: 'KeyB' },
  },
  {
    id: 'browser-select-element',
    label: 'Select element in browser tab',
    after: 'new-browser-tab',
    listed: () => rendererExtension().browser !== undefined,
    defaultCombo: { mod: true, shift: true, key: 'KeyC' },
    winCombo: { mod: true, shift: true, key: 'KeyE' },
  },
  // The rail tools' ⌘-digits, numbered in the rail's reading order with core's
  // (Projects 1, Sessions 2, Files 4, Tabs 7), the Commands dock 8. Pipelines
  // shows only for a connected provider with the capability ticked: while it
  // is hidden ⌘6 is inert (the host's `toggleDock` holds that gate).
  {
    id: 'toggle-tasks',
    label: 'Toggle tasks',
    after: 'toggle-sessions',
    listed: whileTool('tasks'),
    defaultCombo: { mod: true, key: 'Digit3' },
  },
  {
    id: 'toggle-changes',
    label: 'Toggle changes',
    after: 'toggle-files',
    listed: whileTool('changes'),
    defaultCombo: { mod: true, key: 'Digit5' },
  },
  {
    id: 'toggle-pipelines',
    label: 'Toggle pipelines',
    after: 'toggle-changes',
    listed: whileTool('pipelines'),
    defaultCombo: { mod: true, key: 'Digit6' },
  },
  {
    id: 'toggle-commands',
    label: 'Toggle commands',
    after: 'toggle-tabs',
    listed: () => rendererExtension().bottomPanel !== undefined,
    defaultCombo: { mod: true, key: 'Digit8' },
  },
  // The Overview came after the digits were handed out, so it takes the next one.
  {
    id: 'toggle-overview',
    label: 'Toggle overview',
    after: 'toggle-commands',
    listed: whileTool('overview'),
    defaultCombo: { mod: true, key: 'Digit9' },
  },
  // The git client's keys. Pull and push are unbound by default - assign
  // them from Settings › Keyboard shortcuts if wanted.
  {
    id: 'pull',
    label: 'Pull changes',
    after: 'toggle-overview',
    listed: whileTool('changes'),
    defaultCombo: null,
  },
  {
    id: 'push',
    label: 'Push changes',
    after: 'pull',
    listed: whileTool('changes'),
    defaultCombo: null,
  },
  {
    id: 'commit',
    label: 'Stage & commit changes',
    after: 'push',
    listed: whileTool('changes'),
    defaultCombo: { mod: true, key: 'Enter' },
  },
];

/** The rail tool each toggle opens. */
const TOGGLES: Partial<Record<CommandId, string>> = {
  'toggle-tasks': 'tasks',
  'toggle-changes': 'changes',
  'toggle-pipelines': 'pipelines',
  'toggle-overview': 'overview',
};

export const proCommands: ExtensionCommands = {
  list: PRO_COMMANDS,
  useRun() {
    // Inside the git client's provider, like the key handler that calls it.
    const git = useGit();
    return (id, ctx) => {
      const tool = TOGGLES[id];
      if (tool) {
        ctx.toggleTool(tool);
        return;
      }
      switch (id) {
        case 'new-browser-tab':
          ctx.openPage?.('');
          break;
        case 'browser-select-element':
          if (ctx.activeTab?.kind === 'browser') browserTab(ctx.activeTab.id)?.togglePick();
          break;
        case 'toggle-commands':
          ctx.toggleBottomPanel();
          break;
        case 'pull':
          void git.pull();
          break;
        case 'push':
          void git.push();
          break;
        case 'commit':
          if (ctx.openOverlay !== 'changes') ctx.toggleTool('changes');
          requestCommitFocus();
          break;
      }
    };
  },
};
