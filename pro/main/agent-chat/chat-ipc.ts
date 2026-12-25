/**
 * The `chat:*` IPC: the renderer's door to the
 * chat agents, which run in the session daemon or in main (`ChatBackend`).
 *
 * - `chat:open`     → the session's whole chunk log (and starts the agent).
 * - `chat:prompt`   → send a user prompt; `{ error }` when it can't be sent.
 * - `chat:cancel`   → stop the current turn.
 * - `chat:permission` → answer a permission request (`optionId` null = cancel).
 * - `chat:setMode`  → switch the agent's mode.
 * - `chat:setConfig` → change a config option (model, effort, ...).
 * - `chat:stop`     → stop the agent process (the log stays).
 * - `chat:catalog`  → the ACP agent catalog (registry.ts); `chat:install` a binary agent.
 * - `chat:chunks`   (main → every window) `{ sessionId, chunks }` as they happen.
 *
 * A deleted session's agent and log go through `forget` (main's db delete
 * hook - never a renderer call, which can't tell "deleted" from "not visible
 * to this user"). The session's command and folder are read from its row in
 * main, never taken from the caller. The row's status is written here (single writer, covered
 * even when no window shows the session).
 */
import type { StreamChunk } from '@tanstack/ai';
import { isTrustedSender } from '../../../src/main/ipc-util';
import type { ChatStatus } from './acp-chat';
import type { ChatImage } from './acp-translate';
import type { ChatBackend } from './chat-backend';
import type { ChatLaunch } from './chat-host';
import type { AwayChange } from './chat-away';
import type { ChatChunkAt } from './chat-state';
import { assertChatSessionId } from './chat-log';
import type { AgentRegistry, Catalog } from './registry';
import { isCodexChatCommand, isPlausibleOpenAiKey, type AgentKeyStore } from './agent-keys';
import { codexOnHostText } from './agents';
import type { IpcRegistrar } from '../../../src/main/pro-ipc';

const CHANNELS = [
  'chat:open',
  'chat:prompt',
  'chat:cancel',
  'chat:permission',
  'chat:setMode',
  'chat:setConfig',
  'chat:stop',
  'chat:catalog',
  'chat:install',
  'chat:terminalStatus',
  'chat:awayReport',
  'chat:apiKeyStatus',
  'chat:setApiKey',
] as const;

export type ChatSessionInfo = { command: string; cwd: string };

export type ChatIpcDeps = {
  /** Where the agents run: the session daemon or this process (chat-backend.ts). */
  backend: ChatBackend;
  /** The chat session's launch command + folder, or null when it is not a chat session. */
  loadSession: (sessionId: string) => Promise<ChatSessionInfo | null>;
  writeStatus: (sessionId: string, status: ChatStatus) => Promise<void>;
  /** The session's chunk log, read off disk (`<userData>/agent-chats/<id>/chunks.jsonl`). */
  readLog: (sessionId: string) => Promise<StreamChunk[]>;
  /** The env a session's agent runs with (the user's PATH, `d0 browser`'s token) - passed with every launch. */
  env: (sessionId: string) => Promise<NodeJS.ProcessEnv>;
  /**
   * Last say over a launch (agent-keys.ts): an agent that runs on a stored
   * API key gets it here, or is refused with the reason (`{ error }`).
   */
  prepareLaunch?: (launch: ChatLaunch) => Promise<ChatLaunch | { error: string }>;
  /** The stored agent API keys (agent-keys.ts) - the renderer learns only whether one is set. */
  keys?: Pick<AgentKeyStore, 'has' | 'set'>;
  /** `reset`: events were missed - windows reload the chat from its log. */
  broadcast: (payload: {
    sessionId: string;
    chunks: StreamChunk[];
    reset?: boolean;
    /** A terminal chat's chunks: where they belong (chat-state.ts › ChatChunkAt). */
    at?: ChatChunkAt;
  }) => void;
  /** The main window's webContents - the only one that raises the away alerts. */
  isMainWindow?: (wcId: number) => boolean;
  /**
   * Away alerts that come after the report was spent - a host reconciled
   * when it first connected: sent to the main window.
   */
  pushAway?: (changes: AwayChange[]) => void;
  /** The ACP agent catalog (registry.ts) behind the New Session dialog. */
  registry?: Pick<AgentRegistry, 'list' | 'install'>;
  /**
   * The catalog and installs for a session on a remote host:
   * each agent's state THERE, a binary agent relayed and unpacked there.
   */
  hostAgents?: {
    list: (hostId: string, refresh: boolean) => Promise<Catalog>;
    install: (hostId: string, agentId: string) => Promise<{ command: string } | { error: string }>;
  };
  /**
   * Sessions whose folder is on a remote host: their
   * agent runs in that host's daemon with the HOST's login env - the launch
   * carries no env of this machine (`envFrom: 'host'`, `prepareLaunch` never
   * runs: no OpenAI key leaves the laptop) - and their log is read from
   * the host in pages. Absent: every session runs here, as before.
   */
  remote?: RemoteChatDeps;
};

export type RemoteChatDeps = {
  /** The host a session folder lives on, null = this machine (waits for the remote roots). */
  hostOf: (cwd: string) => Promise<string | null>;
  /** Why that host cannot run the agent now (unreachable, a runtime without `chats`), or null. */
  refusal: (hostId: string) => string | null;
  label: (hostId: string) => string;
  /** The session's log, read from the host in pages (`chatReadLog`). */
  readLog: (hostId: string, sessionId: string) => Promise<StreamChunk[]>;
  /** Whether a session's agent runs on a host - a stopping quit never ends it. */
  isRemote?: (sessionId: string) => boolean;
};

function isSessionId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    assertChatSessionId(value);
    return true;
  } catch {
    return false;
  }
}

/** A host id as the hosts store makes them (hosts-ipc.ts › isHostId) - never option-shaped. */
function isHostIdArg(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(value);
}

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
/**
 * Base64 caps - per image (~3.75 MB of picture; agents cap lower anyway) and
 * per prompt: the prompt and the attachments chunk cross the daemon socket,
 * whose frames are capped at 8 MB (daemon/protocol.ts).
 */
const MAX_IMAGE_B64 = 5_000_000;
const MAX_IMAGES_B64 = 6_000_000;
const MAX_IMAGES = 8;
/** Prompt text cap - with the images it stays well under a daemon frame. */
const MAX_PROMPT_TEXT = 1_000_000;

/** Pasted images from the renderer, validated (null = reject the request). */
export function parseImages(value: unknown): ChatImage[] | null {
  if (!Array.isArray(value) || value.length > MAX_IMAGES) return null;
  const out: ChatImage[] = [];
  for (const v of value) {
    const img = v as { mimeType?: unknown; data?: unknown } | null;
    if (typeof img?.mimeType !== 'string' || !IMAGE_TYPES.has(img.mimeType)) return null;
    if (typeof img.data !== 'string' || !img.data || img.data.length > MAX_IMAGE_B64) return null;
    if (!/^[A-Za-z0-9+/=]+$/.test(img.data)) return null;
    out.push({ mimeType: img.mimeType, data: img.data });
  }
  if (out.reduce((n, img) => n + img.data.length, 0) > MAX_IMAGES_B64) return null;
  return out;
}

/** A chat session's row status: the agent's and its terminals', the busier wins. Pure. */
export function combineStatus(agent?: ChatStatus, terminals?: ChatStatus): ChatStatus {
  if (agent === 'needs-input' || terminals === 'needs-input') return 'needs-input';
  if (agent === 'active' || terminals === 'active') return 'active';
  return 'idle';
}

export type ChatIpc = {
  dispose: () => void;
  /**
   * What the agents are doing at launch (the reconcile read it) - until then
   * main writes no combined status (see `seeded`).
   */
  seed: (live: Array<{ sessionId: string; status: ChatStatus }>) => void;
  /** The startup reconcile's alerts (chat-session-row.ts › reconcileChatStatuses). */
  reportAway: (changes: AwayChange[]) => void;
  /** Chats mid-turn / blocked on the user - the quit confirm counts them. */
  busy: () => { working: number; waiting: number };
  /** Stop every agent (Settings › Sessions › Stop all, a stopping quit). */
  stopAll: () => Promise<void>;
  /** The session row was deleted: stop its agent (silently) and remove its chat log. */
  forget: (sessionId: string) => Promise<void>;
};

export function registerChatIpc(deps: ChatIpcDeps, ipc: IpcRegistrar): ChatIpc {
  const { backend } = deps;
  // Chunks fan out to every window; statuses are written to the row by main
  // (single writer - covered whether or not a window shows the session).
  /** Each chat's live status (its agent), for the row and the quit confirm. */
  const statuses = new Map<string, ChatStatus>();
  /** What the session's terminal tabs report (the renderer's observer). */
  const terminalVerdicts = new Map<string, ChatStatus>();
  /** The status last written per session, so an unchanged combination writes nothing. */
  const written = new Map<string, ChatStatus>();

  /**
   * The row shows the agent AND the session's terminals: blocked on the user
   * if either is, working if either is, else idle (combineStatus).
   */
  /**
   * Until main knows what each chat's agent is doing after a launch (the
   * reconcile's `seed`), a terminal verdict alone must not write the row: a
   * session with no "+" tabs reports 'idle' the moment a window shows it,
   * and would overwrite the 'needs-input' of an agent the daemon kept.
   */
  let seeded = false;
  const writeCombined = (sessionId: string): void => {
    if (!seeded) return;
    const next = combineStatus(statuses.get(sessionId), terminalVerdicts.get(sessionId));
    if (written.get(sessionId) === next) return;
    written.set(sessionId, next);
    deps.writeStatus(sessionId, next).catch((error: unknown) => {
      console.warn('[agent-chat] status write failed:', error);
      // Not written after all: the next change writes it again instead of
      // being skipped as a repeat (review, 2026-10-06).
      if (written.get(sessionId) === next) written.delete(sessionId);
    });
  };

  const offEvents = backend.onEvent((ev) => {
    if (ev.type === 'chat-chunks') {
      deps.broadcast({
        sessionId: ev.sessionId,
        chunks: ev.chunks,
        ...(ev.at ? { at: ev.at } : {}),
      });
    } else if (ev.type === 'chat-reset') {
      deps.broadcast({ sessionId: ev.sessionId, chunks: [], reset: true });
    } else {
      if (ev.status === 'idle') statuses.delete(ev.sessionId);
      else statuses.set(ev.sessionId, ev.status);
      writeCombined(ev.sessionId);
    }
  });

  // A chat session's terminal tabs (the renderer derives their verdict as for
  // any session, but a chat session's row is main's to write).
  ipc.handle('chat:terminalStatus', (event, sessionId: unknown, status: unknown) => {
    if (!isTrustedSender(event) || !isSessionId(sessionId)) return false;
    if (status !== 'active' && status !== 'needs-input' && status !== 'idle') return false;
    if (status === 'idle') terminalVerdicts.delete(sessionId);
    else terminalVerdicts.set(sessionId, status);
    writeCombined(sessionId);
    return true;
  });

  /**
   * How the session runs - read from its row, never taken from the caller -
   * and the host it runs on (null = this machine).
   */
  const launchFor = async (
    sessionId: string,
  ): Promise<{ launch: ChatLaunch | { error: string }; hostId: string | null } | null> => {
    const info = await deps.loadSession(sessionId);
    if (!info) return null;
    // Decided before any env is built: a host launch reads nothing it would send.
    const hostId = deps.remote ? await deps.remote.hostOf(info.cwd) : null;
    if (hostId && deps.remote) {
      const refused = deps.remote.refusal(hostId);
      if (refused) return { launch: { error: refused }, hostId };
      // The Codex chat runs on the user's OpenAI key, which never leaves this
      // computer - not even in a launch env held in memory.
      if (isCodexChatCommand(info.command)) {
        return { launch: { error: codexOnHostText(deps.remote.label(hostId)) }, hostId };
      }
      return { launch: { ...info, env: {}, envFrom: 'host' }, hostId };
    }
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(await deps.env(sessionId)))
      if (typeof v === 'string') env[k] = v;
    const launch = { ...info, env };
    return { launch: deps.prepareLaunch ? await deps.prepareLaunch(launch) : launch, hostId: null };
  };

  /** The session's log: this machine's file, or the host's in pages ([] when it cannot be read). */
  const readLogFor = async (sessionId: string, hostId: string | null): Promise<StreamChunk[]> => {
    if (!hostId || !deps.remote) return deps.readLog(sessionId);
    return deps.remote.readLog(hostId, sessionId).catch(() => []);
  };

  ipc.handle('chat:open', async (event, sessionId: unknown) => {
    if (!isTrustedSender(event) || !isSessionId(sessionId)) return null;
    const planned = await launchFor(sessionId);
    if (!planned) return null;
    const { launch, hostId } = planned;
    // Not launchable as it stands (a missing API key, a host that is away):
    // the history still shows.
    if ('error' in launch)
      return { chunks: await readLogFor(sessionId, hostId), error: launch.error };
    // Viewing a chat brings its agent up (resuming the conversation), so the
    // first prompt does not wait for the launch. The log is read here, off
    // disk - never over the daemon socket, whose frames it can outgrow (a
    // host's crosses the bridge in pages) - and shown even when the agent
    // could not be brought up (the history is real; the next prompt says why
    // it can't be sent).
    await backend.open(sessionId, launch);
    return { chunks: await readLogFor(sessionId, hostId) };
  });

  ipc.handle(
    'chat:prompt',
    async (event, sessionId: unknown, text: unknown, images: unknown = []) => {
      if (!isTrustedSender(event) || !isSessionId(sessionId)) return { error: 'invalid request' };
      if (typeof text !== 'string') return { error: 'empty prompt' };
      const attached = parseImages(images);
      if (!attached) return { error: 'invalid images' };
      if (!text.trim() && attached.length === 0) return { error: 'empty prompt' };
      // The prompt crosses the daemon socket in one frame (8 MB at most).
      if (text.length > MAX_PROMPT_TEXT)
        return { error: 'The message is too long (1 MB at most).' };
      const planned = await launchFor(sessionId);
      if (!planned) return { error: 'not a chat session' };
      const { launch } = planned;
      if ('error' in launch) return { error: launch.error };
      return backend.prompt(sessionId, launch, text, attached);
    },
  );

  ipc.handle('chat:apiKeyStatus', async (event) => {
    if (!isTrustedSender(event) || !deps.keys) return { openai: false };
    return { openai: await deps.keys.has('openai') };
  });
  ipc.handle('chat:setApiKey', async (event, provider: unknown, key: unknown) => {
    if (!isTrustedSender(event) || !deps.keys || provider !== 'openai') {
      return { error: 'invalid request' };
    }
    if (key !== null && (typeof key !== 'string' || !isPlausibleOpenAiKey(key))) {
      return { error: 'That does not look like an OpenAI API key (sk-…).' };
    }
    const stored = await deps.keys.set('openai', key);
    return stored ? { ok: true } : { error: 'Secure storage is unavailable on this system.' };
  });

  ipc.handle('chat:cancel', async (event, sessionId: unknown) => {
    if (!isTrustedSender(event) || !isSessionId(sessionId)) return false;
    return backend.cancel(sessionId);
  });

  ipc.handle(
    'chat:permission',
    async (event, sessionId: unknown, requestId: unknown, optionId: unknown) => {
      if (!isTrustedSender(event) || !isSessionId(sessionId)) return false;
      if (typeof requestId !== 'string') return false;
      if (optionId !== null && typeof optionId !== 'string') return false;
      return backend.respond(sessionId, requestId, optionId);
    },
  );

  ipc.handle('chat:setMode', async (event, sessionId: unknown, modeId: unknown) => {
    if (!isTrustedSender(event) || !isSessionId(sessionId)) return { error: 'invalid request' };
    if (typeof modeId !== 'string' || !modeId) return { error: 'invalid mode' };
    return backend.setMode(sessionId, modeId);
  });

  ipc.handle(
    'chat:setConfig',
    async (event, sessionId: unknown, configId: unknown, value: unknown) => {
      if (!isTrustedSender(event) || !isSessionId(sessionId)) return { error: 'invalid request' };
      if (typeof configId !== 'string' || !configId) return { error: 'invalid option' };
      if (typeof value !== 'string' && typeof value !== 'boolean')
        return { error: 'invalid value' };
      return backend.setConfig(sessionId, configId, value);
    },
  );

  // Edit session changed the command: the old agent goes, and every window
  // hears it stopped; the next prompt starts the new command.
  ipc.handle('chat:stop', async (event, sessionId: unknown) => {
    if (!isTrustedSender(event) || !isSessionId(sessionId)) return false;
    return backend.stop(sessionId);
  });

  // What chats did while the app was closed (startup reconcile): the main
  // window raises the alerts once - answering spends the report, so a reload
  // or a second window never repeats them. Waits for the reconcile if asked
  // first (bounded - a reconcile that never comes means nothing to tell).
  // Each reconcile reports (this machine's at launch, each host's when it
  // first connects): what comes before the report is spent joins it, what
  // comes after goes to the main window on its own (`pushAway`).
  let release: () => void = () => {};
  const awayReady = new Promise<void>((resolve) => {
    release = resolve;
    setTimeout(resolve, 30_000).unref?.();
  });
  const awayPending: AwayChange[] = [];
  let awaySpent = false;
  const reportAway = (changes: AwayChange[]): void => {
    if (awaySpent) {
      if (changes.length > 0) deps.pushAway?.(changes);
      return;
    }
    awayPending.push(...changes);
    release();
  };
  ipc.handle('chat:awayReport', async (event) => {
    if (!isTrustedSender(event)) return [];
    if (deps.isMainWindow && !deps.isMainWindow(event.sender.id)) return [];
    await awayReady;
    if (awaySpent) return [];
    awaySpent = true;
    return awayPending.splice(0);
  });

  // The New Session dialog's agent catalog, and installing a binary agent.
  // `hostId`: the catalog as that host can run it.
  ipc.handle('chat:catalog', async (event, refresh: unknown, hostId: unknown) => {
    if (!isTrustedSender(event)) return null;
    if (hostId !== undefined && hostId !== null) {
      if (!isHostIdArg(hostId) || !deps.hostAgents) return null;
      return deps.hostAgents.list(hostId, refresh === true);
    }
    if (!deps.registry) return null;
    return deps.registry.list({ refresh: refresh === true });
  });

  ipc.handle('chat:install', async (event, agentId: unknown, hostId: unknown) => {
    if (!isTrustedSender(event)) return { error: 'unavailable' };
    if (typeof agentId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(agentId)) {
      return { error: 'invalid agent' };
    }
    if (hostId !== undefined && hostId !== null) {
      if (!isHostIdArg(hostId)) return { error: 'invalid host' };
      if (!deps.hostAgents) return { error: 'unavailable' };
      return deps.hostAgents.install(hostId, agentId);
    }
    if (!deps.registry) return { error: 'unavailable' };
    return deps.registry.install(agentId);
  });

  return {
    seed: (live) => {
      for (const { sessionId, status } of live) {
        if (status !== 'idle' && !statuses.has(sessionId)) statuses.set(sessionId, status);
      }
      seeded = true;
      for (const sessionId of new Set([...statuses.keys(), ...terminalVerdicts.keys()])) {
        writeCombined(sessionId);
      }
    },
    reportAway: (changes) => reportAway(changes),
    busy: () => {
      let working = 0;
      let waiting = 0;
      for (const [sessionId, s] of statuses) {
        // A host's agent keeps running through any quit of this app.
        if (deps.remote?.isRemote?.(sessionId)) continue;
        if (s === 'needs-input') waiting++;
        else if (s === 'active') working++;
      }
      return { working, waiting };
    },
    stopAll: () => backend.stopAll(),
    forget: async (sessionId) => {
      if (isSessionId(sessionId)) await backend.forget(sessionId);
    },
    dispose: () => {
      offEvents();
      for (const channel of CHANNELS) ipc.removeHandler(channel);
    },
  };
}
