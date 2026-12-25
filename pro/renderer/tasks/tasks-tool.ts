import { SquareKanban } from 'lucide-react';
import type { ProSettingsSection, RailTool } from '@renderer/lib/extension/types';
import { TasksDockPanel } from './tasks-dock-panel';
import { TasksSettingsSection } from './tasks-settings-section';
import { TasksToolProvider } from './tasks-tool-provider';
import { TasksView } from './tasks-view';

/**
 * The Tasks tool window (⌘3): the project's kanban board, or its Jira board.
 */
export const tasksTool: RailTool = {
  id: 'tasks',
  icon: SquareKanban,
  label: 'Tasks',
  Provider: TasksToolProvider,
  DockPanel: TasksDockPanel,
  View: TasksView,
};

/** Settings › Tasks: which agent a task card launches. */
export const tasksSettingsSection: ProSettingsSection = {
  id: 'tasks',
  label: 'Tasks',
  icon: SquareKanban,
  description: 'Defaults for the sessions you start from a task card.',
  Body: TasksSettingsSection,
};
