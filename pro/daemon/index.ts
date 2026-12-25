import type { DaemonExtension } from '../../src/main/daemon/daemon-extension';
// Relative, not `@main`: the remote runtime's own build resolves only the
// `@pro` aliases (electron.vite.config.ts › remoteDaemonRuntime).
import { remoteDaemon } from './remote-serving';
import { ChatHost } from '../main/agent-chat/chat-host';
import { hostCliChats } from '../main/agent-chat/cli-chat-host';
import { chatServerExtension } from './chat-server-extension';
import { PRO_PROTOCOL } from './pro-protocol';
import { proDaemonFlags } from './pro-flags';

/** The app's `@pro/daemon`: the remote host runtime, the chats beside the terminals. */
export const proDaemon: DaemonExtension = {
  remote: remoteDaemon,
  protocol: PRO_PROTOCOL,
  localServer: (args, host) => {
    const flags = proDaemonFlags(args.argv);
    return chatServerExtension({
      // Chat agents: they outlive the
      // app like the terminals. Each launch carries its own env from main - the
      // daemon's (ELECTRON_RUN_AS_NODE) never reaches an agent.
      // A remote daemon builds its own (with the host's env, remote-serving.ts).
      ...(flags.chatRoot && !args.remote ? { chats: new ChatHost({ root: flags.chatRoot }) } : {}),
      ...(flags.claudeRecords && flags.usageCaptures
        ? {
            cli: hostCliChats(host, flags.claudeRecords, flags.usageCaptures, flags.codexRecords),
          }
        : {}),
    });
  },
};
