/**
 * Where a terminal's Claude chat runs:
 * beside its terminal in the session daemon when
 * this build's daemon holds that terminal - so it follows the tab with no app
 * attached, and a later client (a phone) talks to the same watcher - else in
 * main (`CliChats`), as for in-process terminals or an older daemon's.
 *
 * The daemon's chunks come back as chat events over the chat channel
 * (chat-backend.ts relays every one to the windows, `cli:<ptyId>` keys
 * included); main's own go out through `CliChats`' emit as before. Windows
 * are viewers in both: in the daemon a viewer is named `<client>:<window>`,
 * so main tracks which tabs each window watches there to release them.
 */
import type { StreamChunk } from '@tanstack/ai';
import type { ChatImage } from './acp-translate';
import { cliViewKey, type CliChatResult, type CliChats } from './claude-cli-chat';
import type { ChatChannel } from './chat-backend';
import type { CliEditQueueResult, CliOpenReply } from '../../daemon/chat-host-api';
import { chatEpochOf } from './chat-state';

/** What the `cliChat:*` IPC drives (cli-chat-ipc.ts). */
export type CliChatsApi = Pick<
  CliChats,
  | 'open'
  | 'prompt'
  | 'cancel'
  | 'respond'
  | 'answer'
  | 'setMode'
  | 'dialogKey'
  | 'editQueue'
  | 'release'
  | 'releaseViewer'
  | 'close'
  | 'disposeAll'
>;

export type CliDaemon = {
  /** Whether this tab's chat runs in the daemon beside its terminal. */
  here: (ptyId: string) => Promise<boolean>;
  call: ChatChannel['call'];
};

export class CliChatRouter implements CliChatsApi {
  /** Per tab in the daemon: the windows watching it there. */
  private readonly remoteViewers = new Map<string, Set<string>>();

  constructor(
    private readonly local: CliChats,
    private readonly daemon: () => Promise<CliDaemon | null>,
  ) {}

  /**
   * Where each tab's chat was last followed. One watcher per tab: two (main's
   * and the daemon's, after the answer to "does the daemon hold it" changed -
   * a tab opened before its spawn was routed) streamed the same conversation
   * twice, and a start-over folded both copies into one message (`/clear`
   * read `/clear/clear`, 2026-11-09).
   */
  private readonly placed = new Map<string, 'local' | 'daemon'>();

  private async remote(ptyId: string): Promise<CliDaemon | null> {
    const d = await this.daemon().catch(() => null);
    const here = d !== null && (await d.here(ptyId).catch(() => false));
    await this.place(ptyId, here ? 'daemon' : 'local');
    return here ? d : null;
  }

  /** Follow the tab on one side only: moving, the other side lets go of it. */
  private async place(ptyId: string, where: 'local' | 'daemon'): Promise<void> {
    const was = this.placed.get(ptyId);
    this.placed.set(ptyId, where);
    if (was === undefined || was === where) return;
    if (where === 'daemon') {
      // The daemon's watcher takes the permission folder over: keep it.
      await this.local.close(ptyId, { keepAsk: true });
      return;
    }
    for (const viewer of [...(this.remoteViewers.get(ptyId) ?? [])]) {
      this.releaseRemote(ptyId, viewer);
    }
  }

  async open(ptyId: string, viewer?: string): Promise<StreamChunk[] | null> {
    const d = await this.remote(ptyId);
    if (!d) return this.local.open(ptyId, viewer);
    if (viewer !== undefined) {
      let set = this.remoteViewers.get(ptyId);
      if (!set) this.remoteViewers.set(ptyId, (set = new Set()));
      set.add(viewer);
    }
    try {
      const first = await d.call<CliOpenReply | StreamChunk[] | null>('cliOpen', {
        ptyId,
        viewer: viewer ?? 'main',
      });
      // A daemon that answers the whole history at once.
      if (first === null || Array.isArray(first)) return first;
      // The rest of a history too big for one reply, page by page up to its
      // length at the open: what came after reaches the windows as live chunks.
      const out = [...first.chunks];
      // Pages of the same conversation only: one that started over meanwhile
      // answers null (its reset reloads the views).
      const epoch = chatEpochOf(out);
      while (out.length < first.total) {
        const page = await d.call<StreamChunk[] | null>('cliHistory', {
          ptyId,
          from: out.length,
          to: first.total,
          ...(epoch !== null ? { epoch } : {}),
        });
        // No longer followed, or started over (its reset reloads the views).
        if (!page || page.length === 0) break;
        out.push(...page);
      }
      return out;
    } catch {
      return null;
    }
  }

  async prompt(ptyId: string, text: string, images: ChatImage[] = []): Promise<CliChatResult> {
    const d = await this.remote(ptyId);
    if (!d) return this.local.prompt(ptyId, text, images);
    return d
      .call<CliChatResult>('cliPrompt', { ptyId, text, images })
      .catch(() => ({ error: 'The session daemon is not reachable.' }));
  }

  async cancel(ptyId: string): Promise<boolean> {
    const d = await this.remote(ptyId);
    return d
      ? d.call<boolean>('cliCancel', { ptyId }).catch(() => false)
      : this.local.cancel(ptyId);
  }

  async respond(ptyId: string, requestId: string, optionId: string | null): Promise<boolean> {
    const d = await this.remote(ptyId);
    return d
      ? d.call<boolean>('cliRespond', { ptyId, requestId, optionId }).catch(() => false)
      : this.local.respond(ptyId, requestId, optionId);
  }

  async answer(
    ptyId: string,
    requestId: string,
    answers: Record<string, string>,
  ): Promise<boolean> {
    const d = await this.remote(ptyId);
    return d
      ? d.call<boolean>('cliAnswer', { ptyId, requestId, answers }).catch(() => false)
      : this.local.answer(ptyId, requestId, answers);
  }

  async setMode(ptyId: string, modeId: string): Promise<CliChatResult> {
    const d = await this.remote(ptyId);
    if (!d) return this.local.setMode(ptyId, modeId);
    return d
      .call<CliChatResult>('cliSetMode', { ptyId, modeId })
      .catch(() => ({ error: 'The session daemon is not reachable.' }));
  }

  async dialogKey(ptyId: string, keyId: string): Promise<CliChatResult> {
    const d = await this.remote(ptyId);
    if (!d) return this.local.dialogKey(ptyId, keyId);
    return d
      .call<CliChatResult>('cliDialogKey', { ptyId, keyId })
      .catch(() => ({ error: 'The session daemon is not reachable.' }));
  }

  async editQueue(ptyId: string): Promise<CliEditQueueResult> {
    const d = await this.remote(ptyId);
    if (!d) return this.local.editQueue(ptyId);
    return d
      .call<CliEditQueueResult>('cliEditQueue', { ptyId })
      .catch(() => ({ error: 'The session daemon is not reachable.' }));
  }

  release(ptyId: string, viewer: string): void {
    this.local.release(ptyId, viewer);
    this.releaseRemote(ptyId, viewer);
  }

  private releaseRemote(ptyId: string, viewer: string): void {
    const set = this.remoteViewers.get(ptyId);
    if (!set?.delete(viewer)) return;
    if (set.size === 0) this.remoteViewers.delete(ptyId);
    void this.daemon()
      .then((d) => d?.call('cliRelease', { ptyId, viewer }))
      .catch(() => undefined);
  }

  releaseViewer(viewer: string): void {
    this.local.releaseViewer(viewer);
    for (const [ptyId, set] of [...this.remoteViewers]) {
      if (set.has(viewer)) this.release(ptyId, viewer);
    }
  }

  async close(ptyId: string): Promise<void> {
    // The tab closed: every window lets go of it there too (the daemon stops
    // following after its grace).
    for (const viewer of [...(this.remoteViewers.get(ptyId) ?? [])]) this.release(ptyId, viewer);
    this.placed.delete(ptyId);
    await this.local.close(ptyId);
  }

  /** `cli:<ptyId>` of every tab a window watches in the daemon. */
  followedKeys(): string[] {
    return [...this.remoteViewers.keys()].map(cliViewKey);
  }

  async disposeAll(): Promise<void> {
    // The daemon's watchers stay with the daemon; it drops this client's
    // viewers when the connection closes.
    this.remoteViewers.clear();
    this.placed.clear();
    await this.local.disposeAll();
  }
}
