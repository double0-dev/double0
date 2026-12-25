import type { PreloadExtension } from '../../src/preload/extension';
import { commandsBridge } from './commands';
import { d0Bridge } from './d0';
import { hostingReposBridge, integrationsBridge, mergeRequestsBridge } from './integrations';
import { gitClientBridge } from './git';
import { sessionViewBridge, cliChatBridge } from './chat';
import { browserTabsBridge } from './browser';
import { terminalServersBridge } from './servers';
import { handoverBridge, hostsBridge, projectsBridge } from './hosts';
import { jiraBridge } from './jira';
import { pipelinesBridge } from './pipelines';
import { taskImagesBridge } from './tasks';
import { updaterBridge } from './updater';
import { builtinToolsBridge } from './builtin-tools';
import { usageBridge } from './usage';
import { insightsBridge } from './insights';
import { notifyBridge } from './notify';
import { shipBridge } from './ship';
import { devicesBridge } from './devices';

const bridges = {
  builtinTools: builtinToolsBridge,
  chat: sessionViewBridge,
  cliChat: cliChatBridge,
  commands: commandsBridge,
  d0: d0Bridge,
  devices: devicesBridge,
  handover: handoverBridge,
  hosts: hostsBridge,
  hostingRepos: hostingReposBridge,
  insights: insightsBridge,
  integrations: integrationsBridge,
  jira: jiraBridge,
  mergeRequests: mergeRequestsBridge,
  notify: notifyBridge,
  pipelines: pipelinesBridge,
  projects: projectsBridge,
  ship: shipBridge,
  taskImages: taskImagesBridge,
  updater: updaterBridge,
  usage: usageBridge,
};

/** The app's `@pro/preload`: Pro's bridges, spread into `window.api`. */
export const proPreload: PreloadExtension<
  typeof bridges,
  typeof gitClientBridge,
  typeof browserTabsBridge,
  typeof terminalServersBridge
> = {
  bridges,
  gitClient: gitClientBridge,
  browserTabs: browserTabsBridge,
  terminalServers: terminalServersBridge,
};
