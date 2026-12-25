import type { BottomPanelSlot } from '@renderer/lib/extension/types';
import { requestCommandRun } from './command-run-requests';
import { CommandsDock } from './commands-dock';
import { CommandsRailBadge } from './commands-rail-badge';
import { usePaletteCommands } from './palette-commands';

/**
 * The Commands dock (⌘8): saved and detected project commands in persistent
 * shells under the workspace. Pro.
 */
export const commandsDockSlot: BottomPanelSlot = {
  Dock: CommandsDock,
  requestRun: requestCommandRun,
  usePaletteCommands,
  RailBadge: CommandsRailBadge,
};
