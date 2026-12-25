import { app, BrowserWindow, safeStorage } from 'electron';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { claudeSessionRecordsDir, codexSessionRecordsDir } from '../../../src/main/agent-resume';
import { usageCapturePath } from '../usage/agent-usage';
import { d0TerminalEnv } from '../d0/d0-main';
import type {
  RuntimeSessionsContext,
  RuntimeSessionsStarted,
} from '../../../src/main/runtime-sessions';
import { onSessionRowChanged, onSessionRowDeleted } from '../../../src/main/db/ipc';
import { currentHostRoots, hostOfPathNow } from '../../../src/main/host-roots';
import { runtimeReady } from '../../../src/main/host-runtime';
import { canKeepSecrets } from '../secure-storage';
import { agentTerminal, liveTerminalIds, onTerminalClosed } from '../../../src/main/terminal';
import { AgentKeyStore, prepareChatLaunch } from './agent-keys';
import {
  HostChatRouter,
  createChatBackend,
  inProcessChatBackend,
  withQueuedForget,
} from './chat-backend';
import { agentEnv, chatPath, findOnChatPath } from './chat-env';
import { ChatHost } from './chat-host';
import { chatRootOf } from './chat-daemons';
import type { ChatChannel } from './chat-backend';
import { registerChatIpc } from './chat-ipc';
import { ChatLog } from './chat-log';
import {
  chatSessionHosts,
  loadChatSession,
  reconcileChatStatuses,
  writeChatStatus,
} from './chat-session-row';
import { CliChats, cliViewKey, removeStaleAskDirs } from './claude-cli-chat';
import { registerCliChatIpc } from './cli-chat-ipc';
import { CliChatRouter } from './cli-chat-router';
import { AgentRegistry, type HostAgentTarget } from './registry';
import { platformKey } from './registry-model';

/**
 * The chat sessions in main
 * - `MainExtension.chats`. Moved
 * here from `main/index.ts` as it was: the chat backend (the session daemon's
 * chat host, or this process's), the host router, the chat IPC, the agent
 * registry and keys, and the chat view over a terminal's agent CLI. Main asks
 * back only what its quit, Stop all and startup sweep need (`RuntimeSessionsStarted`).
 */
export function startChats(ctx: RuntimeSessionsContext): RuntimeSessionsStarted {
  const { terminalBackend, hosts } = ctx;
  const ipc = ctx.ipcFor('chat');
  const chatRoot = chatRootOf(app.getPath('userData'));
  /** Main's own chat host - only when no session daemon runs (createChatBackend). */
  let inProcessChats: ChatHost | null = null;
  // Set once the CLI chat router exists (below); a daemon resync resets the
  // terminal chats it follows there.
  let followedCli: () => string[] = () => [];
  // Chat agents follow the terminals: in the session daemon when it won (they
  // outlive the app like shells do), else in this process.
  const localChats = createChatBackend({
    channel: (terminalBackend.extensionChannel?.() ??
      Promise.resolve(null)) as Promise<ChatChannel | null>,
    inProcess: () => {
      inProcessChats = new ChatHost({ root: chatRoot });
      return inProcessChatBackend(inProcessChats);
    },
    followedCli: () => followedCli(),
    log: (message) => console.log(`[agent-chat] ${message}`),
  });
  // A deleted session's chat on a host that is away:
  // forgotten there on its next connect. Beside the host's facts file - never
  // in it (the facts are rewritten whole on every connect).
  const chatForgetsPath = (hostId: string): string =>
    join(
      app.getPath('userData'),
      'hosts',
      `${hostId.replace(/[^A-Za-z0-9-]/g, '')}.chat-forgets.json`,
    );
  const readChatForgets = (hostId: string): string[] => {
    try {
      const list: unknown = JSON.parse(readFileSync(chatForgetsPath(hostId), 'utf8'));
      return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  };
  const writeChatForgets = (hostId: string, ids: string[]): void => {
    try {
      if (ids.length === 0) rmSync(chatForgetsPath(hostId), { force: true });
      else {
        mkdirSync(dirname(chatForgetsPath(hostId)), { recursive: true });
        writeFileSync(chatForgetsPath(hostId), JSON.stringify(ids), { mode: 0o600 });
      }
    } catch (err) {
      console.warn('[agent-chat] could not keep the pending forgets:', err);
    }
  };
  /** A host session's row, read again: the host its project lives on now (null = here). */
  const chatSessionHost = async (sessionId: string): Promise<string | null> => {
    await runtimeReady();
    const info = await loadChatSession(sessionId).catch(() => null);
    return info ? hostOfPathNow(info.cwd) : null;
  };
  // Chat agents of a session on a remote host run in that host's daemon;
  // every other one in the backend above.
  const chatBackend = new HostChatRouter({
    local: localChats,
    hostOfPath: (cwd) => hostOfPathNow(cwd),
    hostOfSession: chatSessionHost,
    channelFor: (hostId) => hosts.extensionChannel(hostId) as ChatChannel | null,
    label: (hostId) => hosts.label(hostId) ?? hostId,
    chatHosts: () =>
      hosts
        .statuses()
        .map((st) => st.id)
        .filter((id) => hosts.supports(id, 'chats')),
    queueForget: (hostId, sessionId) =>
      writeChatForgets(hostId, withQueuedForget(readChatForgets(hostId), sessionId)),
    log: (message) => console.log(`[agent-chat] ${message}`),
  });
  /** The forgets a host missed while away, sent now (failures stay queued). */
  const flushChatForgets = async (hostId: string): Promise<void> => {
    const ids = readChatForgets(hostId);
    if (ids.length === 0) return;
    const failed: string[] = [];
    for (const sessionId of ids) {
      await hosts.call(hostId, 'chatForget', { sessionId }).catch(() => failed.push(sessionId));
    }
    writeChatForgets(hostId, failed);
  };
  // What each host's chats did while this app was closed or away: read once
  // per launch, the first time its daemon of this build attaches.
  const reconciledChatHosts = new Set<string>();

  // Chat sessions: the renderer's door to the
  // agents, their chunks fanned out to every window.
  const agentKeys = new AgentKeyStore(join(app.getPath('userData'), 'agent-keys.json'), {
    // Linux with no keyring falls back to a fixed password (`basic_text`):
    // that is plaintext in all but name, so no key is stored there
    // (review, 2026-10-06; secure-storage.ts).
    available: () => canKeepSecrets(safeStorage, process.platform),
    encrypt: (plain) => safeStorage.encryptString(plain),
    decrypt: (data) => safeStorage.decryptString(data),
  });
  /** Why a host's daemon cannot run a chat agent now, or null. */
  const hostChatRefusal = (hostId: string): string | null => {
    const label = hosts.label(hostId) ?? 'the server';
    if (hosts.status(hostId)?.state !== 'connected')
      return `${label} is unreachable - the agent keeps running there.`;
    if (!hosts.supports(hostId, 'chats'))
      return `Update the runtime on ${label} to run chat agents there.`;
    return null;
  };
  /** A host as the agent catalog sees it (its platform, its PATH, its install folder). */
  const hostAgentTarget = async (hostId: string): Promise<HostAgentTarget> => {
    const [os, arch] = (hosts.status(hostId)?.facts?.platform ?? '').split('-');
    const root = await hosts.root(hostId);
    const rt = hosts.runtime(hostId);
    return {
      label: hosts.label(hostId) ?? hostId,
      platformKey: os && arch ? platformKey(os, arch) : null,
      binRoot: `${root.replace(/\/+$/, '')}/agents/bin`,
      which: async (bin) => !!(await rt.which(bin)),
      exists: (path) =>
        rt.fs.stat(path).then(
          () => true,
          () => false,
        ),
      install: async (args, body) => {
        const transferId = await hosts.putTransfer(hostId, body);
        return hosts.call(hostId, 'chatInstall', { ...args, transferId });
      },
    };
  };
  const agentRegistry = new AgentRegistry({ root: chatRoot, which: findOnChatPath });
  const chatIpc = registerChatIpc(
    {
      backend: chatBackend,
      // What chats did while the app was closed is raised by the main window only.
      isMainWindow: ctx.isMainWindow,
      loadSession: loadChatSession,
      readLog: (sessionId) => new ChatLog(chatRoot, sessionId).read(),
      writeStatus: writeChatStatus,
      // The user's login PATH: a GUI app inherits launchd's minimal one, where
      // `npx` and agent binaries are not found. Never double0's own CLI shims
      // (a dev build launched from a double0 terminal inherits them): an agent
      // run through them would get terminal hooks it can't use.
      // Plus `d0` for the session (d0/d0-main.ts) - its browser tab and the rest:
      // the chat agent's token is its session's, `d0` first on PATH.
      env: async (sessionId) => {
        const browser = d0TerminalEnv(`chat:${sessionId}`);
        const path = await chatPath();
        return {
          ...agentEnv(process.env, browser.binDir ? `${browser.binDir}${delimiter}${path}` : path),
          ...browser.env,
        };
      },
      registry: agentRegistry,
      // The catalog and installs as a host can run them.
      hostAgents: {
        list: async (hostId, refresh) => {
          const why = hostChatRefusal(hostId);
          if (why) return { agents: [], source: 'bundled', fetchedAt: null, unavailable: why };
          const target = await hostAgentTarget(hostId).catch(() => null);
          if (!target)
            return {
              agents: [],
              source: 'bundled',
              fetchedAt: null,
              unavailable: hostChatRefusal(hostId) ?? 'unavailable',
            };
          return agentRegistry.listFor(target, { refresh });
        },
        install: async (hostId, agentId) => {
          const why = hostChatRefusal(hostId);
          if (why) return { error: why };
          const target = await hostAgentTarget(hostId).catch(() => null);
          if (!target) return { error: hostChatRefusal(hostId) ?? 'unavailable' };
          return agentRegistry.installOn(agentId, target);
        },
      },
      // A Codex chat runs on the user's OpenAI API key only (agent-keys.ts).
      keys: agentKeys,
      prepareLaunch: (launch) =>
        prepareChatLaunch(launch, {
          keys: agentKeys,
          codexHome: join(app.getPath('userData'), 'codex-chat-home'),
        }),
      // A chat on a host's folder runs in that host's daemon with the host's
      // own env - never here with the host's path.
      remote: {
        hostOf: async (cwd) => {
          await runtimeReady();
          return hostOfPathNow(cwd);
        },
        refusal: hostChatRefusal,
        label: (hostId) => hosts.label(hostId) ?? hostId,
        readLog: (hostId, sessionId) => chatBackend.readLog(hostId, sessionId),
        isRemote: (sessionId) => !!chatBackend.hostOfSessionNow(sessionId),
      },
      // Host alerts that come after the report was spent go to the main window.
      pushAway: (changes) => ctx.mainWebContents()?.send('chat:awayLate', changes),
      broadcast: (payload) => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send('chat:chunks', payload);
        }
      },
    },
    ipc,
  );
  // A deleted session (its own delete or a project cascade) takes its agent
  // and chat log with it - decided here, where deletes are real.
  // Only sessions that ever chatted have a log folder; a terminal session's
  // delete must not wake (or start) the daemon for nothing.
  const offSessionDeleted = onSessionRowDeleted((id) => {
    if (!/^[0-9a-f-]{8,64}$/i.test(id)) return;
    // A host session's chat is forgotten on its host (queued while away).
    if (chatBackend.hostOfSessionNow(id) || existsSync(join(chatRoot, id))) void chatIpc.forget(id);
    hosts.forwards.releaseHolder(`agent:chat:${id}`);
  });
  // Where each chat session lives, known before a delete takes its row away.
  void chatSessionHosts()
    .then((rows) => {
      for (const r of rows) {
        if (chatBackend.hostOfSessionNow(r.id) === undefined)
          chatBackend.noteSession(r.id, r.hostId ?? null);
      }
    })
    .catch(() => undefined);
  const offChatRows = onSessionRowChanged((row) => {
    const r = row as { id?: unknown; runtime?: unknown; projectId?: unknown };
    if (typeof r.id !== 'string' || r.runtime !== 'acp') return;
    const root = currentHostRoots().find((x) => x.projectId === r.projectId);
    chatBackend.noteSession(r.id, root?.hostId ?? null);
  });
  // A host's daemon of this build attached (first connect and every
  // reconnect): its pending forgets go, the chats windows show reload, and
  // the first time in a launch its chat rows are reconciled with what its
  // agents did meanwhile.
  const offChatHosts = hosts.onAttached((hostId) => {
    if (!hosts.supports(hostId, 'chats')) return;
    chatBackend.ensureHost(hostId);
    chatBackend.announceHost(hostId);
    void flushChatForgets(hostId);
    if (reconciledChatHosts.has(hostId)) return;
    reconciledChatHosts.add(hostId);
    reconcileChatStatuses({ live: () => chatBackend.liveOn(hostId) }, { hostId })
      .then(({ alerts, live }) => {
        chatIpc.seed(live);
        chatIpc.reportAway(alerts);
      })
      .catch((err: unknown) => {
        reconciledChatHosts.delete(hostId);
        console.warn(`[agent-chat] reconcile on ${hostId} failed:`, err);
      });
  });
  // The chat view over a terminal tab's own `claude` or `codex` (claude-cli-chat.ts).
  const claudeRecords = claudeSessionRecordsDir(app.getPath('userData'));
  const codexRecords = codexSessionRecordsDir(app.getPath('userData'));
  const cliChats = new CliChats({
    recordsDir: claudeRecords,
    codexRecordsDir: codexRecords,
    terminal: agentTerminal(),
    usageFile: usageCapturePath,
    emit: (ptyId, chunks, reset, at) => {
      const payload = {
        sessionId: cliViewKey(ptyId),
        chunks,
        ...(reset ? { reset } : {}),
        ...(at ? { at } : {}),
      };
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send('chat:chunks', payload);
      }
    },
  });
  void terminalBackend.ready().then(async () => {
    const live = liveTerminalIds();
    await removeStaleAskDirs(claudeRecords, live);
    await removeStaleAskDirs(codexRecords, live);
  });
  const cliTerminal = agentTerminal();
  // Beside its terminal in the session daemon when that holds it, else here.
  const cliRouter = new CliChatRouter(cliChats, async () => {
    const channel = (await terminalBackend.extensionChannel?.()) as ChatChannel | null | undefined;
    return channel
      ? {
          // The daemon holding the tab hosts the chat view beside it (`welcome.cli`).
          here: async (ptyId) =>
            (await terminalBackend.currentDaemonWelcome?.(ptyId))?.cli === true,
          call: channel.call,
        }
      : null;
  });
  followedCli = () => cliRouter.followedKeys();
  const disposeCliChatIpc = registerCliChatIpc(cliRouter, cliTerminal.mayDrive, ipc);
  const offTerminalClosed = onTerminalClosed((id) => void cliRouter.close(id));
  const dispose = (): void => {
    offSessionDeleted();
    offChatRows();
    offChatHosts();
    offTerminalClosed();
    disposeCliChatIpc();
    void cliRouter.disposeAll();
    chatIpc.dispose();
    // In-process agents cannot outlive the app (spawned in their own process
    // group, they would be orphaned); the daemon's follow the quit's intent.
    inProcessChats?.stopAll();
  };

  return {
    noun: 'chat',
    busy: () => chatIpc.busy(),
    inProcess: () => inProcessChats !== null,
    stopAllOn: (hostId) => chatBackend.stopAllOn(hostId),
    // The sweep only knows terminals, so a chat whose agent the daemon kept is
    // set back to what it is doing, and every other busy chat session is stale
    // (its agent is gone). This machine's chats: a host's are reconciled when
    // it attaches.
    afterSessionSweep: () =>
      reconcileChatStatuses(localChats, { hostId: null })
        .then(({ alerts, live }) => {
          chatIpc.seed(live);
          chatIpc.reportAway(alerts);
        })
        .catch((err: unknown) => {
          console.warn('[agent-chat] status reconcile failed:', err);
          // Never leave main unable to write chat statuses.
          chatIpc.seed([]);
          chatIpc.reportAway([]);
        }),
    sessionHost: chatSessionHost,
    dispose,
  };
}
