import type { RendererExtension } from '../../src/renderer/src/lib/extension/types';
import { browserSettingsSection, browserSlot } from './browser/browser-slot';
import { changesTool, gitSlot } from './changes/changes-slot';
import { chatSlot } from './chat/chat-slot';
import { hostsSettingsSection, hostsSlot } from './hosts/hosts-slot';
import { commandsDockSlot } from './commands/commands-slot';
import { proCommands } from './commands/keyboard-commands';
import { startGlanceAlerts } from './usage-insights/glance-alerts';
import { SessionCostItem, TodaySpendItem } from './usage-insights/glance-items';
import { overviewTool } from './overview/overview-tool';
import { pipelinesTool } from './pipelines/pipelines-tool';
import {
  changesSettingsSection,
  integrationsSettingsSection,
} from './integrations/integrations-settings';
import { tasksSettingsSection, tasksTool } from './tasks/tasks-tool';
import { mirrorAutoCheck } from './updates/auto-check-mirror';
import { updatesSlot } from './updates/updates-slot';
import { SupportRow } from './support-links';
import { proSettingsDocSections, proSettingsStorageKeys } from './settings-doc';
import { proDataTransfer } from './db/transfer';
import { integrationsSlot, useProRailToolAvailability } from './integrations/slot';
import { UsageStatusBarItem } from './usage/usage-status';
import { alertsSlot, notificationsSettingsSection } from './notifications/alerts-slot';
import { agentToolsSettingsSection } from './d0/d0-slot';
import { automationsSettingsSection } from './automations/automations-slot';
import { D0ActivityToasts } from './d0/activity-toast';
import { deviceTabKind } from './devices/devices-slot';
import { BuiltinToolsRows } from './builtin-tools/builtin-tools-rows';
import { InsightsRow } from './builtin-tools/insights-row';
import { bootBuiltinTools } from './builtin-tools/settings';
import { unavailableTabNote } from './builtin-tools/unavailable-tab';

// Settings › General › Built-in tools, as this window booted: the slots are
// fixed for its life, so a turned-off tool is simply not registered (its
// saved tabs show the core placeholder, a link opens in the system browser).
// Read here, at module load, which main.tsx's import of this module is.
const tools = bootBuiltinTools();
// Only an official build updates itself (main registers no updater otherwise).
const updates = window.api?.updater?.enabled?.() === true;

/** The official build's `@pro/renderer`. */
export const proRenderer: RendererExtension = {
  start() {
    // The updater's "check automatically" choice into main's timers.
    if (updates) mirrorAutoCheck();
    // Usage budgets and the Monday summary.
    startGlanceAlerts();
  },
  railTools: [overviewTool, changesTool, pipelinesTool, tasksTool],
  // The rail's default order: the Overview first, the git, CI and board tools
  // after the core's.
  railOrder: ['overview', 'projects', 'sessions', 'tabs', 'files', 'changes', 'pipelines', 'tasks'],
  // Pipelines shows only for a project with the capability ticked on a
  // connected provider.
  useRailToolAvailability: useProRailToolAvailability,
  updates: updates ? updatesSlot : undefined,
  bottomPanel: commandsDockSlot,
  // The tool toggles, the browser keys and the git keys.
  commands: proCommands,
  git: gitSlot,
  browser: tools.browser ? browserSlot : undefined,
  // iOS simulators and Android devices in a tab.
  tabKinds: tools.devices ? [deviceTabKind] : [],
  unavailableTab: unavailableTabNote,
  sessionView: chatSlot,
  hosts: hostsSlot,
  // Run commands, task boards and Jira in Settings › export / import.
  dataTransfer: proDataTransfer,
  // The features' settings in the settings document and reset.
  settingsDocSections: proSettingsDocSections,
  settingsStorageKeys: proSettingsStorageKeys,
  generalRows: [SupportRow, InsightsRow],
  workspaceRows: [BuiltinToolsRows],
  // The plan usage popover after the Inputs list; the toasts of what agents
  // did through `d0` (drawn once per window, over the workspace).
  statusBarItems: [TodaySpendItem, UsageStatusBarItem, D0ActivityToasts],
  // A session's API-equivalent cost on its sidebar row.
  sessionRowItems: [SessionCostItem],
  // The connected accounts on core's repo pickers, rail and settings document.
  integrations: integrationsSlot,
  // OS notifications and sounds when a session needs you.
  alerts: alertsSlot,
  settingsSections: [
    integrationsSettingsSection,
    changesSettingsSection,
    tasksSettingsSection,
    browserSettingsSection,
    agentToolsSettingsSection,
    automationsSettingsSection,
    hostsSettingsSection,
    notificationsSettingsSection,
  ],
};
