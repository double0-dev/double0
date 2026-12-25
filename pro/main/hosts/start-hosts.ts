import { app, BrowserWindow, type WebContents } from 'electron';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sweepStaleSessions } from '../../../src/main/crash-recovery';
import { ensureSocketDir } from '../../../src/main/daemon/daemon-launcher';
import { onSessionRowChanged, onSessionRowDeleted } from '../../../src/main/db/ipc';
import { remoteGitError, runGit } from '../../../src/main/git';
import { appSshKeyFiles } from '../../../src/main/git-credentials';
import { setGitRemoteHooks } from '../../../src/main/git-remote-hooks';
import { currentHostRoots, hostOfPathNow, onHostRootsChanged } from '../../../src/main/host-roots';
import { pathFor, runtimeFor, setHostRuntimeLookup } from '../../../src/main/host-runtime';
import { defaultShell } from '../../../src/main/launch-materialize';
import type {
  RemoteHosts,
  RemoteHostsContext,
  RemoteHostsStarted,
} from '../../../src/main/remote-hosts';
import { setRemoteSpawnPlanner, setSignInFlow } from '../../../src/main/remote-terminals';
import {
  endSessionTerminals,
  setTerminalHostAgentTools,
  setTerminalSignInHosts,
} from '../../../src/main/terminal';
import {
  forgetHostServers,
  forgetOpenedPort,
  openServerForward,
  setServerForwarder,
} from '../browser/servers';
import { openSignInPage, runSignInAction } from './sign-in-pages';
import {
  agentCommand,
  kindAction,
  parseSignInPtyId,
  readAgentAuth,
  signInCommand,
  vetSignInUrl,
  type SignInKind,
} from './agent-sign-in';
import { AppAgent } from './app-agent';
import { agentDirsResolver, localMachineName, registerHandoverIpc } from './handover';
import { parseHostFacts } from './host-config';
import { HostKeyStore, sshKeygenPath } from './host-keys';
import { HostManager } from './host-manager';
import { HostRouter } from './host-router';
import {
  forwardRows,
  pushForwardsChanged,
  pushHostStatuses,
  pushLoginNeeded,
  registerHostsIpc,
} from './hosts-ipc';
import { localAgentSocket } from './local-agent';
import {
  PortForwards,
  parsePortMemory,
  portMemoryKey,
  rememberPort,
  terminalForwarder,
  type PortMemory,
} from './port-forward';
import { registerProjectsOriginsIpc } from './projects-origins';
import { hasPinnedKeys, trustProviderHostKey } from './provider-host-keys';
import { remoteLaunchRequest, remoteShellRequest } from './remote-shell';
import { SessionManifestSync } from './session-manifests';
import { controlPathLayout, loginShellLine, resolveSshPath } from './ssh-argv';

/**
 * The remote hosts in main
 * - `MainExtension.remoteHosts`.
 * Moved here from `main/index.ts` as it was: the host router every
 * terminal goes through, the host manager, the port forwards, the host IPC,
 * Run on's origins, the handover and the session manifests. Main keeps the
 * path-to-host resolvers (a remote project's folder never resolves to this
 * machine, with or without Pro) and reads the rest through `RemoteHosts`.
 */
export function startRemoteHosts(ctx: RemoteHostsContext): RemoteHostsStarted {
  const ipc = ctx.ipcFor('remote');
  // Every terminal goes through the host router - local ids to the backend
  // main built, unchanged, a remote project's to that host's daemon over ssh.
  // The router is ready when the local backend is AND the remote project
  // roots are read, so the first creates never mistake a remote folder for a
  // local one.
  const hostRouter = new HostRouter(
    ctx.localBackend,
    (message) => console.log(`[hosts] ${message}`),
    ctx.hostRootsRead,
  );
  const controlLayout = controlPathLayout({
    userData: app.getPath('userData'),
    platform: process.platform,
    shortTmpDir: '/tmp',
    join,
  });
  const hostFactsPath = (hostId: string): string =>
    join(app.getPath('userData'), 'hosts', `${hostId.replace(/[^A-Za-z0-9-]/g, '')}.json`);
  // Dev servers on a host, forwarded to this machine (port-forward.ts):
  // bound below, once the manager that carries their streams exists.
  let portForwards: PortForwards | null = null;
  /** Who else hears a host leave the store (the usage popover's accounts). */
  const hostRemovedListeners = new Set<(hostId: string) => void>();
  const sshPath = resolveSshPath(process.platform, process.env, existsSync);
  // A host's own private key (Add host › Authentication › Private key).
  const hostKeys = new HostKeyStore(
    join(app.getPath('userData'), 'hosts', 'keys'),
    sshKeygenPath(sshPath),
  );
  // Forward SSH agent offers the keys of the accounts connected in double0
  // first (their own agent - app-agent.ts), else the agent ssh would use.
  // A host's git learns a hosting service's pinned ssh keys after a refusal
  // and runs again (git.ts › runGit).
  setGitRemoteHooks({ hasPinnedKeys, trustProviderHostKey });
  // Host terminals: the launch plan a host's daemon materialises, and the
  // agent sign-in terminals (remote-terminals.ts).
  setRemoteSpawnPlanner({ shellRequest: remoteShellRequest, launchRequest: remoteLaunchRequest });
  setSignInFlow({
    parse: parseSignInPtyId,
    startCommand: (kind) => signInCommand(kind as SignInKind),
    startAction: (kind) => kindAction(kind as SignInKind),
    vetUrl: vetSignInUrl,
    agentCommand,
  });
  const appAgent = new AppAgent({ keyFiles: appSshKeyFiles });
  const hostManager = new HostManager({
    agentSocket: async (target) => (await appAgent.socket()) ?? localAgentSocket(sshPath, target),
    router: hostRouter,
    identityFile: (hostId) => hostKeys.pathFor(hostId),
    identityHasPassphrase: (hostId) => hostKeys.hasPassphrase(hostId),
    // Its terminals' servers go first (the chips drop), then the forwards.
    onHostRemoved: (hostId) => {
      forgetHostServers(hostId);
      portForwards?.releaseHost(hostId);
      for (const l of hostRemovedListeners) l(hostId);
    },
    // Remove runtime / everything: no daemon there to stream through, so no
    // forward stays open - the manual ones included (nothing re-binds them).
    onHostRuntimeRemoved: (hostId) => portForwards?.releaseHost(hostId),
    appVersion: app.getVersion(),
    runtimeDir: () => {
      // Unpacked in a packaged app (electron-builder.yml › asarUnpack): read
      // as plain files - the `tar` package must never walk the asar layer.
      const dir = join(ctx.mainDir, 'remote').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
      return existsSync(join(dir, 'daemon-remote.js')) ? dir : null;
    },
    sshPath,
    // The login tab runs in this machine's own shell: cmd.exe / PowerShell on
    // Windows, whose quoting is not a POSIX shell's.
    loginLine: (file, argv) =>
      loginShellLine(file, argv, { platform: process.platform, shell: defaultShell() }),
    controlPath: controlLayout?.path ?? null,
    prepareControlDir: () => {
      if (controlLayout) ensureSocketDir(controlLayout.dir);
    },
    readFacts: (hostId) => {
      try {
        return parseHostFacts(JSON.parse(readFileSync(hostFactsPath(hostId), 'utf8')));
      } catch {
        return null;
      }
    },
    writeFacts: (hostId, facts) => {
      try {
        if (facts === null) rmSync(hostFactsPath(hostId), { force: true });
        else {
          mkdirSync(dirname(hostFactsPath(hostId)), { recursive: true });
          writeFileSync(hostFactsPath(hostId), JSON.stringify(facts));
        }
      } catch (err) {
        console.warn('[hosts] could not write host facts:', err);
      }
    },
    onChange: (statuses) =>
      pushHostStatuses(
        BrowserWindow.getAllWindows()
          .filter((w) => !w.isDestroyed())
          .map((w) => w.webContents),
        statuses,
      ),
    onLoginNeeded: (hostId) => pushLoginNeeded(ctx.mainWebContents(), hostId),
    log: (message) => console.log(`[hosts] ${message}`),
    // A host's daemon answered: the sessions of ITS projects that the database
    // calls busy with no live terminal there are stale. A host that
    // never connects this launch sweeps nothing - its statuses stand.
    onHostReady: (hostId, liveIds) => {
      sweepStaleSessions(liveIds, { hostId }).then(
        (reset) => {
          if (reset.length > 0)
            console.log(`[hosts] reset ${reset.length} stale session(s) on ${hostId}`);
        },
        (err) => console.warn('[hosts] stale-session sweep failed:', err),
      );
    },
  });
  const forwardsPath = join(app.getPath('userData'), 'hosts', 'forwards.json');
  let forwardMemory: PortMemory | null = null;
  const portMemory = (): PortMemory => {
    if (!forwardMemory) {
      try {
        forwardMemory = parsePortMemory(readFileSync(forwardsPath, 'utf8'));
      } catch {
        forwardMemory = {};
      }
    }
    return forwardMemory;
  };
  // Written at most every 2 s, and once more at quit - never a synchronous
  // write per opened port.
  let forwardsWrite: NodeJS.Timeout | null = null;
  const flushForwardMemory = (): void => {
    if (forwardsWrite) clearTimeout(forwardsWrite);
    forwardsWrite = null;
    if (!forwardMemory) return;
    try {
      mkdirSync(dirname(forwardsPath), { recursive: true });
      writeFileSync(forwardsPath, JSON.stringify(forwardMemory));
    } catch (err) {
      console.warn('[hosts] could not write forwards:', err);
    }
  };
  portForwards = new PortForwards({
    channelFor: (hostId) => hostManager.forwardChannel(hostId),
    preferredPort: (hostId, port) => portMemory()[portMemoryKey(hostId, port)] ?? null,
    remember: (hostId, port, localPort) => {
      const memory = portMemory();
      if (memory[portMemoryKey(hostId, port)] === localPort) return;
      forwardMemory = rememberPort(memory, hostId, port, localPort);
      forwardsWrite ??= setTimeout(flushForwardMemory, 2000);
    },
    log: (message) => console.log(`[hosts] ${message}`),
  });
  const forwards = portForwards;
  setServerForwarder(
    terminalForwarder(
      forwards,
      (hostId, port) => portMemory()[portMemoryKey(hostId, port)] ?? null,
    ),
  );
  // A host whose daemon runs a `d0 browser` socket gets `d0` in its terminals
  // - the token is made there.
  // `d0` on a host whose daemon runs its socket (`browser` cap).
  setTerminalHostAgentTools((hostId) => hostManager.supports(hostId, 'browser'));
  // An agent sign-in terminal names its host by id: only a host in the store.
  setTerminalSignInHosts((hostId) => hostManager.status(hostId) !== null);
  // The hosts remote projects live on connect as soon as both are known.
  const connectProjectHosts = (): void =>
    hostManager.ensureConnected(new Set(currentHostRoots().map((r) => r.hostId)));
  const offHostRoots = onHostRootsChanged(connectProjectHosts);
  const allWebContents = (): WebContents[] =>
    BrowserWindow.getAllWindows()
      .filter((w) => !w.isDestroyed())
      .map((w) => w.webContents);
  const disposeHostsIpcHandlers = registerHostsIpc(
    {
      manager: hostManager,
      keys: {
        save: (hostId, key) => hostKeys.save(hostId, key),
        info: (hostId) => hostKeys.info(hostId),
        remove: (hostId) => hostKeys.remove(hostId),
      },
      afterSync: connectProjectHosts,
      openForward: openServerForward,
      // Agent sign-in on a host: the CLIs'
      // own status commands, run there with the host's env and PATH.
      signIn: {
        auth: async (hostId) => {
          const status = hostManager.status(hostId);
          if (!status) return { error: 'Unknown host', code: 'EINVAL' };
          const home = status.facts?.home;
          if (status.state !== 'connected' || !home) {
            const label = hostManager.label(hostId) ?? hostId;
            return { error: `${label} is unreachable`, code: 'EHOSTDOWN' };
          }
          return { agents: await readAgentAuth(hostManager.runtime(hostId), home) };
        },
        open: openSignInPage,
        action: runSignInAction,
      },
      // Settings › Hosts › Forwards.
      forwards: {
        list: (hostId) => forwardRows(forwards.list(), hostId),
        // No terminal counts the port as opened after a Stop, so nothing
        // re-binds it until the user opens it again.
        stop: (hostId, port) => {
          forgetOpenedPort(hostId, port);
          return forwards.stop(hostId, port);
        },
        // "Forward a port…": the user's own open, held until Stopped or the
        // host goes; never remembered across launches (the local port is).
        open: async (hostId, port) => {
          const status = hostManager.status(hostId);
          if (!status) return { error: 'Unknown host', code: 'EINVAL' };
          const label = hostManager.label(hostId) ?? hostId;
          if (status.state !== 'connected') {
            return { error: `${label} is unreachable`, code: 'EHOSTDOWN' };
          }
          if (!hostManager.supports(hostId, 'forward')) {
            return { error: `Update the runtime on ${label} to forward ports`, code: 'ENOTSUP' };
          }
          const local = await forwards.hold(`manual:${hostId}:${port}`, hostId, port);
          if (local === null) {
            return {
              error: `Could not forward port ${port} - ${label} has as many forwards as it may (stop one first), or no local port was free.`,
              code: 'EBUSY',
            };
          }
          return { url: `http://127.0.0.1:${local}` };
        },
      },
    },
    ipc,
  );
  const offForwardsChanged = forwards.onChange(() => pushForwardsChanged(allWebContents()));
  // Run on / handover: which repository each project folder is, on any machine.
  // Hosts are only synced with remote sessions on, so
  // a host here is always one the flag allowed.
  setHostRuntimeLookup((hostId) =>
    hostManager.status(hostId) ? hostManager.runtime(hostId) : null,
  );
  const disposeProjectsOrigins = registerProjectsOriginsIpc(
    {
      host: (hostId) => {
        const status = hostManager.status(hostId);
        if (!status) return { error: 'Unknown host', code: 'EINVAL' };
        const label = hostManager.label(hostId) ?? hostId;
        const home = status.facts?.home;
        if (status.state !== 'connected' || !home) {
          return { error: `${label} is unreachable`, code: 'EHOSTDOWN' };
        }
        return { runtime: hostManager.runtime(hostId), home, label };
      },
      hostProjectRoots: (hostId) =>
        currentHostRoots()
          .filter((r) => r.hostId === hostId)
          .map((r) => r.path),
      runGit: (cwd, args) => runGit(cwd, args, { timeoutMs: 10_000 }),
    },
    ipc,
  );
  // "Move session to …": git and
  // files on whichever machine each side's folder lives on.
  const disposeHandover = registerHandoverIpc(
    {
      run: (cwd, args) => runGit(cwd, args, { timeoutMs: 120_000 }),
      fsFor: (path) => runtimeFor(path).fs,
      pathFor: (path) => pathFor(path),
      agentDirsFor: agentDirsResolver({
        userData: app.getPath('userData'),
        remoteHostOf: (path) => hostOfPathNow(path),
        exec: (path, script) => runtimeFor(path).exec('sh', ['-c', script], { cwd: path }),
      }),
      machineLabel: (path) => {
        const hostId = hostOfPathNow(path);
        return hostId ? (hostManager.label(hostId) ?? hostId) : localMachineName();
      },
      hostLabelOf: (path) => {
        const hostId = hostOfPathNow(path);
        return hostId ? (hostManager.label(hostId) ?? hostId) : null;
      },
      hostLabel: (hostId) => hostManager.label(hostId) ?? null,
      remoteError: remoteGitError,
      endSession: async (sessionId, folder) => {
        // Its "+" tabs are in its persisted layout; the rest are its by id.
        let extra: string[] = [];
        try {
          const [{ getDb }, { sessionLayouts }, { eq }, { layoutPtyIds }] = await Promise.all([
            import('../../../src/main/db/client'),
            import('../../../src/main/db/schema'),
            import('drizzle-orm'),
            import('../../../src/main/stale-sessions'),
          ]);
          const rows = await (
            await getDb()
          )
            .select({ layout: sessionLayouts.layout })
            .from(sessionLayouts)
            .where(eq(sessionLayouts.sessionId, sessionId));
          extra = rows.flatMap((r) => layoutPtyIds(r.layout));
        } catch (err) {
          console.warn('[handover] could not read the layout:', err);
        }
        const ended = endSessionTerminals(sessionId, extra);
        const hostId = hostOfPathNow(folder);
        if (hostId) await hostManager.forgetSession(hostId, sessionId).catch(() => undefined);
        return ended;
      },
    },
    ipc,
  );
  // A remote session's host manifest follows its row: written on add, label
  // or folder change, removed on archive or delete.
  const manifests = new SessionManifestSync({
    roots: currentHostRoots,
    publish: (hostId, m) => hostManager.publishSession(hostId, m),
    forget: (hostId, id) => hostManager.forgetSession(hostId, id),
    connectedHosts: () =>
      hostManager
        .statuses()
        .filter((s) => s.state === 'connected')
        .map((s) => s.id),
  });
  const offManifestRows = onSessionRowChanged((row) => {
    void manifests.rowChanged(row as Record<string, unknown>);
  });
  const offManifestDeletes = onSessionRowDeleted((id) => void manifests.rowDeleted(id));
  const dispose = (): void => {
    disposeHandover();
    offManifestRows();
    offManifestDeletes();
    offHostRoots();
    offForwardsChanged();
    disposeHostsIpcHandlers();
    disposeProjectsOrigins();
    setHostRuntimeLookup(() => null);
    hostManager.close();
    appAgent.close();
    setServerForwarder(null);
    forwards.dispose();
    flushForwardMemory();
  };

  const hosts: RemoteHosts = {
    status: (hostId) => hostManager.status(hostId),
    statuses: () => hostManager.statuses(),
    label: (hostId) => hostManager.label(hostId),
    supports: (hostId, cap) => hostManager.supports(hostId, cap),
    runtime: (hostId) => hostManager.runtime(hostId),
    root: (hostId) => hostManager.root(hostId),
    call: (hostId, op, args) => hostManager.call(hostId, op, args),
    cast: (hostId, op, args, cap) => hostManager.cast(hostId, op, args, cap),
    putTransfer: (hostId, body) => hostManager.putTransfer(hostId, body),
    extensionChannel: (hostId) => hostManager.extensionChannel(hostId),
    onOpEvent: (listener) => hostManager.onOpEvent(listener),
    onAttached: (listener) => hostManager.onAttached(listener),
    onDisconnected: (hostId, listener) => hostManager.onDisconnected(hostId, listener),
    onHostRemoved: (listener) => {
      hostRemovedListeners.add(listener);
      return () => hostRemovedListeners.delete(listener);
    },
    hostOfTerminal: (ptyId) => hostRouter.hostOf(ptyId),
    forwards: {
      hold: (holder, hostId, port) => forwards.hold(holder, hostId, port),
      releaseHolder: (holder) => forwards.releaseHolder(holder),
      list: () => forwards.list(),
    },
  };
  return { backend: hostRouter, hosts, dispose };
}
