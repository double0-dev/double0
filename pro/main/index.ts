import type { MainExtension } from '@main/extension';
import { UPDATES_ENABLED } from '@main/app-icon';
import { registerCommandsIpc } from './commands/commands';
import { onProjectRowsChanged } from '@main/project-rows';
import { setGitCredentials } from '@main/git-credentials';
import { registerJiraIpc } from './jira/jira';
import {
  appSshKeyFiles,
  getIntegrationsGitEnv,
  onProjectsChanged,
  registerIntegrationsIpc,
} from './integrations/integrations';
import { registerGitClientIpc } from './git/git-client';
import { registerMergeRequestsIpc } from './merge-requests';
import { registerShipDraftsIpc } from './ship/draft-ipc';
import { registerHostingReposIpc } from './hosting-repos';
import { disposePipelineFeedsForWindow, registerPipelinesIpc } from './pipelines';
import { registerTaskImagesIpc } from './tasks/task-images-ipc';
import { registerUpdaterIpc } from './updater/updater';
import { startRemoteHosts } from './hosts/start-hosts';
import { startChats } from './agent-chat/start-chats';
import { stopChatsOnOtherBuild } from './agent-chat/chat-daemons';
import { chatDaemonArgs } from './agent-chat/chat-daemon-args';
import { PRO_PROTOCOL } from '../daemon/pro-protocol';
import { startBrowser } from './browser/start-browser';
import { PRO_TABLES } from './db/tables';
import { proDeleteCascade } from './db/cascade';
import { startUsage } from './usage/start-usage';
import { startInsightsWhileOn } from './usage-insights/start-insights';
import { registerNotifyIpc } from './notify/notify';
import { deviceManager, startDevices } from './devices/start-devices';
import { builtinTools, onBuiltinToolsChanged, registerBuiltinToolsIpc } from './builtin-tools';

/** The app's `@pro/main`. */
export const proMain: MainExtension = {
  // Saved commands, the Tasks board and Jira: their tables on
  // core's DB bridge, and the cascades a delete replays into them.
  db: { tables: PRO_TABLES, cascade: proDeleteCascade },
  // The remote hosts: the host router every terminal goes through.
  remoteHosts: startRemoteHosts,
  // The chat sessions: agents beside the terminals, the CLI chat view.
  runtimeSessions: startChats,
  // The plan usage popover: Claude Code's status line in every launch, the
  // accounts its captures (and Codex's app server) report.
  statusLine: startUsage,
  // The chats' ops on the session daemon's wire, the daemon's flags for them,
  // and the older build's daemon that still runs some.
  daemonProtocol: PRO_PROTOCOL,
  daemonArgs: chatDaemonArgs,
  onDaemonAttach: stopChatsOnOtherBuild,
  // Browser tabs and `d0 browser`.
  browser: startBrowser,
  register(ctx) {
    // Settings › General › Built-in tools: the browser and device tab switches,
    // mirrored from the renderer.
    const disposeBuiltinTools = registerBuiltinToolsIpc(ctx.ipcFor('builtinTools'), ctx.userData);
    // Git-hosting account integrations (Settings › Integrations):
    // their tokens and ssh wrapper reach every app-spawned git through core's
    // credentials seam, and a projects / sessions write re-reads the scopes.
    const disposeIntegrations = registerIntegrationsIpc(ctx.ipcFor('integrations'));
    const undoCredentials = setGitCredentials({
      gitEnv: getIntegrationsGitEnv,
      appSshKeyFiles,
    });
    const offProjectRows = onProjectRowsChanged(onProjectsChanged);
    // The git client's handlers (history, diffs, commit, merge, stash, tags,
    // fetch / pull / push) - core keeps what sessions and worktrees need.
    const disposeGitClient = registerGitClientIpc(ctx.ipcFor('changes'));
    // Open merge / pull requests for the Changes dock.
    const disposeMergeRequests = registerMergeRequestsIpc(ctx.ipcFor('changes'));
    // Commit message drafts from the user's own Claude Code.
    const disposeShipDrafts = registerShipDraftsIpc(ctx.ipcFor('ship'));
    // Clone a repo from a connected account.
    const disposeHostingRepos = registerHostingReposIpc(ctx.ipcFor('integrations'));
    // CI pipelines for the Pipelines tool window.
    const disposePipelines = registerPipelinesIpc(ctx.ipcFor('pipelines'));
    // Runnable commands a project declares, for the Commands dock's DETECTED tab.
    const disposeCommands = registerCommandsIpc(undefined, {
      ipc: ctx.ipcFor('commands'),
      platformFor: ctx.hostPlatformOf,
      // Run rows target the session's device while the device tab is there
      // (and the user has not turned it off).
      devices: () => builtinTools().devices && deviceManager() !== null,
    });
    // Jira connections (Settings › Integrations › Jira) + ticket calls.
    const disposeJira = registerJiraIpc(ctx.ipcFor('jira'));
    // The Tasks board's image store: write / read / remove the bytes and copy
    // them into a session's folder at launch (the cascade's removal is core).
    const disposeTaskImages = registerTaskImagesIpc(ctx.ipcFor('tasks'));
    // Update checks against the GitHub releases + the in-app installer download.
    // Main owns the timers and the once-per-version
    // notification so torn-off windows can't duplicate them. Only an official
    // build has an updater (app-icon.ts › UPDATES_ENABLED).
    const disposeUpdater = UPDATES_ENABLED
      ? registerUpdaterIpc({
          ipc: ctx.ipcFor('updates'),
          windows: ctx.windows,
          mainWindow: ctx.mainWindow,
          onRestart: ctx.restart.onPhase,
          confirmRestart: ctx.restart.confirm,
        })
      : null;
    // Session alerts as OS notifications (and the Settings test): the core
    // build raises none - its sessions show status in the app and the dock.
    const disposeNotify = registerNotifyIpc(ctx.ipcFor('notifications'));
    // The device tab: iOS simulators and Android devices.
    //
    const disposeDevices = startDevices({
      ipc: ctx.ipcFor('devices'),
      userData: ctx.userData,
      windows: ctx.windows,
    });
    // Usage insights in the Overview:
    // the agents' own logs indexed in a worker, on the plan usage feature -
    // only while Settings › General › Usage insights is on.
    const disposeInsights = startInsightsWhileOn({
      ipc: ctx.ipcFor('usage'),
      userData: ctx.userData,
      windows: ctx.windows,
      enabled: () => builtinTools().insights,
      onChange: (listener) => onBuiltinToolsChanged(listener),
    });
    return {
      dispose: () => {
        disposeInsights();
        disposeBuiltinTools();
        disposeDevices();
        disposeNotify();
        disposePipelines();
        disposeUpdater?.();
        disposeCommands();
        disposeTaskImages();
        disposeJira();
        disposeHostingRepos();
        disposeShipDrafts();
        disposeMergeRequests();
        disposeGitClient();
        offProjectRows();
        undoCredentials();
        disposeIntegrations();
      },
      forgetWindow: (wcId) => disposePipelineFeedsForWindow(wcId),
    };
  },
};
