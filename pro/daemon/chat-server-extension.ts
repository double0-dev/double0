import type { StreamChunk } from '@tanstack/ai';
import {
  REPLY_BUDGET,
  splitHistory,
  type DaemonServerExtension,
  type ExtensionAnswer,
  type ExtensionConnection,
  type ExtensionIo,
} from '../../src/main/daemon/daemon-server';
import type { ChatHostApi, ChatHostEvent, CliChatsApi, CliOpenReply } from './chat-host-api';
import {
  browserReplyArgs,
  chatConfigArgs,
  chatIdArgs,
  chatInstallArgs,
  chatModeArgs,
  chatOpenArgs,
  chatPromptArgs,
  chatReadLogArgs,
  chatRespondArgs,
  cliAnswerArgs,
  cliHistoryArgs,
  cliIdArgs,
  cliDialogKeyArgs,
  cliModeArgs,
  cliPromptArgs,
  cliRespondArgs,
  cliViewerArgs,
  fitChatEvent,
  PRO_PROTOCOL,
  type BrowserReplyArgs,
  type BrowserReplyResult,
  type BrowserRequestEvent,
  type ChatInstallArgs,
  type ChatInstallResult,
} from './pro-protocol';

/** What the server side needs of the `d0 browser` relay (host-browser.ts implements it). */
export type HostBrowserRelay = {
  /** Who may answer (own-build clients) and how to reach one. */
  bind(io: { recipients(): number[]; send(connId: number, ev: BrowserRequestEvent): void }): void;
  reply(
    connId: number,
    args: BrowserReplyArgs,
    take: (transferId: string) => Buffer | null,
  ): Promise<BrowserReplyResult>;
  /** A client left: it will answer nothing it was asked. */
  connectionGone(connId: number): void;
};

/** What a daemon of this build runs beside its terminals. */
export type ChatServerParts = {
  /**
   * Chat agents - they keep the
   * daemon up like terminals do. Absent: chat calls answer 'no chats'.
   */
  chats?: ChatHostApi;
  /**
   * The chat view over the terminals' own Claude,
   * hosted beside them so it follows a tab with no app
   * attached. `onEvent` carries its chunks (`cli:<ptyId>` chat events).
   */
  cli?: { chats: CliChatsApi; onEvent: (listener: (ev: ChatHostEvent) => void) => () => void };
  /**
   * A binary chat agent unpacked from an archive the client sent with
   * `transferPut` (`chatInstall`) - only a remote daemon.
   */
  chatInstall?: (
    args: ChatInstallArgs,
    take: (transferId: string) => Buffer | null,
  ) => Promise<ChatInstallResult>;
  /**
   * The host's `d0 browser` relay (host-browser.ts):
   * requests go out as `browser-request` events to every client of this
   * daemon's own build, `browserReply` answers them.
   */
  browser?: HostBrowserRelay;
};

const PRO_CALLS = new Set(PRO_PROTOCOL.calls);

/**
 * The leading chunks that fit one reply - at least one, so paging always
 * moves: a single chunk past the frame cap goes as a notice in its place
 * (fitChatEvent's backstop).
 */
function historyPage(ptyId: string, chunks: StreamChunk[]): StreamChunk[] {
  const { head } = splitHistory(chunks);
  if (!head || head.length > 0 || chunks.length === 0) return head ?? [];
  const [ev] = fitChatEvent(
    { type: 'chat-chunks', sessionId: `cli:${ptyId}`, chunks: [chunks[0]] },
    REPLY_BUDGET,
  );
  return ev?.type === 'chat-chunks' ? ev.chunks.slice(0, 1) : [];
}

/**
 * Pro's work on a session daemon: the chat, CLI chat, host
 * install and `d0 browser` relay ops the core server once answered itself,
 * moved here unchanged - the same refusals, the same idle-exit counting, the
 * same events to the clients of this daemon's own build.
 */
export function chatServerExtension(parts: ChatServerParts): DaemonServerExtension {
  const { chats, cli } = parts;
  let io: ExtensionIo | null = null;

  /** The chat ops. */
  const chatCall = async (
    op: string,
    args: unknown,
    c: ExtensionConnection,
  ): Promise<ExtensionAnswer> => {
    if (op === 'chatInstall') {
      const a = chatInstallArgs(args);
      if (!a) return { fail: 'bad args' };
      if (c.stale) return { fail: 'stale' };
      if (!parts.chatInstall) return { fail: 'no installs' };
      return { ok: await parts.chatInstall(a, c.takeTransfer) };
    }
    if (!chats) return { fail: 'no chats' };
    // A refused launch (a host daemon asked without `envFrom: 'host'`) answers its reason -
    // never no reply at all (the server
    // answers a throw as a failure).
    return chatCallOn(chats, op, args, c);
  };

  const exiting = (): boolean => io?.exiting() ?? false;
  const changed = (): void => io?.changed();

  const chatCallOn = async (
    chats: ChatHostApi,
    op: string,
    args: unknown,
    c: ExtensionConnection,
  ): Promise<ExtensionAnswer> => {
    switch (op) {
      case 'chatOpen': {
        const a = chatOpenArgs(args);
        if (!a) return { fail: 'bad args' };
        // Like spawns: another build's app must not start agents here - and
        // nobody once the daemon is shutting down (the agent would outlive it).
        if (c.stale) return { fail: 'stale' };
        if (exiting()) return { fail: 'shutting down' };
        // The log is NOT sent back: it can outgrow a frame. Main reads it
        // off disk (the same file); the renderer merges the overlap.
        const opened = (await chats.open(a.sessionId, a.launch)) !== null;
        changed();
        return { ok: opened };
      }
      case 'chatPrompt': {
        const a = chatPromptArgs(args);
        if (!a) return { fail: 'bad args' };
        if (c.stale) return { fail: 'stale' };
        if (exiting()) return { fail: 'shutting down' };
        const result = await chats.prompt(a.sessionId, a.launch, a.text, a.images);
        changed();
        return { ok: result };
      }
      case 'chatCancel': {
        const a = chatIdArgs(args);
        return a ? { ok: await chats.cancel(a.sessionId) } : { fail: 'bad args' };
      }
      case 'chatRespond': {
        const a = chatRespondArgs(args);
        return a
          ? { ok: chats.respond(a.sessionId, a.requestId, a.optionId) }
          : { fail: 'bad args' };
      }
      case 'chatSetMode': {
        const a = chatModeArgs(args);
        return a ? { ok: await chats.setMode(a.sessionId, a.modeId) } : { fail: 'bad args' };
      }
      case 'chatSetConfig': {
        const a = chatConfigArgs(args);
        return a
          ? { ok: await chats.setConfig(a.sessionId, a.configId, a.value) }
          : { fail: 'bad args' };
      }
      case 'chatStop': {
        const a = chatIdArgs(args);
        if (!a) return { fail: 'bad args' };
        const stopped = chats.stop(a.sessionId);
        changed();
        return { ok: stopped };
      }
      case 'chatForget': {
        const a = chatIdArgs(args);
        if (!a) return { fail: 'bad args' };
        await chats.forget(a.sessionId);
        changed();
        return { ok: true };
      }
      case 'chatLive':
        return { ok: chats.live() };
      case 'chatReadLog': {
        const a = chatReadLogArgs(args);
        if (!a) return { fail: 'bad args' };
        const page = await chats.readPage(a.sessionId, a.offset, a.maxBytes);
        // Only the first line of a page may pass `maxBytes` (a big attachments
        // chunk): one past the frame would drop the connection, and every
        // terminal with it - a notice stands in (fitChatEvent's backstop).
        if (page.chunks.length === 1 && Buffer.byteLength(JSON.stringify(page)) > REPLY_BUDGET) {
          const [ev] = fitChatEvent(
            { type: 'chat-chunks', sessionId: a.sessionId, chunks: page.chunks },
            REPLY_BUDGET,
          );
          return { ok: { ...page, chunks: ev.type === 'chat-chunks' ? ev.chunks : [] } };
        }
        return { ok: page };
      }
      case 'chatStopAll':
        // Settings › Stop all: the app stays up, its views hear the stop.
        chats.stopAll({ announce: true });
        changed();
        return { ok: true };
      default:
        return { fail: 'unknown op' };
    }
  };

  /** The CLI chat ops: a viewer is this client's window, named `<client>:<window>`. */
  const cliCall = async (
    op: string,
    args: unknown,
    c: ExtensionConnection,
  ): Promise<ExtensionAnswer> => {
    if (!cli) return { fail: 'no cli chats' };
    if (c.stale) return { fail: 'stale' };
    const chats = cli.chats;
    switch (op) {
      case 'cliOpen': {
        const a = cliViewerArgs(args);
        if (!a) return { fail: 'bad args' };
        const history = await chats.open(a.ptyId, `${c.id}:${a.viewer}`);
        // The whole conversation in one reply could pass the frame cap (pasted
        // screenshots, long tool output) and drop the connection - every
        // terminal with it (review, 2026-10-06). The reply carries what fits
        // and the length; the client asks the rest page by page (`cliHistory`).
        // Never as chunk events: those reach every window, and one already
        // showing the chat appended the tail twice (2026-11-09).
        const reply: CliOpenReply | null = history
          ? { chunks: historyPage(a.ptyId, history), total: history.length }
          : null;
        return { ok: reply };
      }
      case 'cliHistory': {
        const a = cliHistoryArgs(args);
        if (!a) return { fail: 'bad args' };
        const chunks = chats.history(a.ptyId, a.from, a.to, a.epoch);
        return { ok: chunks ? historyPage(a.ptyId, chunks) : null };
      }
      case 'cliRelease': {
        const a = cliViewerArgs(args);
        if (!a) return { fail: 'bad args' };
        chats.release(a.ptyId, `${c.id}:${a.viewer}`);
        return { ok: true };
      }
      case 'cliPrompt': {
        const a = cliPromptArgs(args);
        return a ? { ok: await chats.prompt(a.ptyId, a.text, a.images) } : { fail: 'bad args' };
      }
      case 'cliCancel': {
        const a = cliIdArgs(args);
        return a ? { ok: await chats.cancel(a.ptyId) } : { fail: 'bad args' };
      }
      case 'cliRespond': {
        const a = cliRespondArgs(args);
        return a
          ? { ok: await chats.respond(a.ptyId, a.requestId, a.optionId) }
          : { fail: 'bad args' };
      }
      case 'cliAnswer': {
        const a = cliAnswerArgs(args);
        return a
          ? { ok: await chats.answer(a.ptyId, a.requestId, a.answers) }
          : { fail: 'bad args' };
      }
      case 'cliSetMode': {
        const a = cliModeArgs(args);
        return a ? { ok: await chats.setMode(a.ptyId, a.modeId) } : { fail: 'bad args' };
      }
      case 'cliEditQueue': {
        const a = cliIdArgs(args);
        return a ? { ok: await chats.editQueue(a.ptyId) } : { fail: 'bad args' };
      }
      case 'cliDialogKey': {
        const a = cliDialogKeyArgs(args);
        return a ? { ok: await chats.dialogKey(a.ptyId, a.keyId) } : { fail: 'bad args' };
      }
      default:
        return { fail: 'unknown op' };
    }
  };

  return {
    bind(bound) {
      io = bound;
      // Chat chunks and statuses reach every client of THIS build. An agent
      // that starts or exits changes what keeps the daemon up.
      const offChats =
        chats?.onEvent((event) => {
          for (const ev of fitChatEvent(event)) bound.broadcast(ev);
          bound.changed();
        }) ?? (() => {});
      // `d0 browser` requests go to every client of this build; the
      // first answer that is not "not shown here" wins (host-browser.ts).
      parts.browser?.bind({ recipients: bound.recipients, send: bound.send });
      const offCli =
        cli?.onEvent((event) => {
          for (const ev of fitChatEvent(event)) bound.broadcast(ev);
        }) ?? (() => {});
      return () => {
        offChats();
        offCli();
        io = null;
      };
    },
    handles: (op) => PRO_CALLS.has(op),
    async call(op, args, c) {
      if (op === 'browserReply') {
        const a = browserReplyArgs(args);
        if (!a) return { fail: 'bad args' };
        if (!parts.browser) return { fail: 'no browser' };
        if (c.stale) return { fail: 'stale' };
        return { ok: await parts.browser.reply(c.id, a, c.takeTransfer) };
      }
      if (op.startsWith('cli')) return cliCall(op, args, c);
      return chatCall(op, args, c);
    },
    cast(op) {
      // Another build's app took over: its chats stop and resume there.
      if (op !== 'chatStopAll') return;
      chats?.stopAll({ announce: true });
      changed();
    },
    count: () => chats?.count ?? 0,
    welcome: () => ({ chats: chats?.count ?? 0, cli: !!cli }),
    stopAll: () => chats?.stopAll(),
    connectionGone(connId) {
      // Its windows show no chat any more.
      cli?.chats.releaseViewers((v) => v.startsWith(`${connId}:`));
      // It answers no `d0 browser` request any more.
      parts.browser?.connectionGone(connId);
    },
    dispose: () => void cli?.chats.disposeAll(),
  };
}
