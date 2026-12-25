/**
 * The `cliChat:*` IPC: the chat view over a terminal tab's own `claude`
 * (claude-cli-chat.ts). Keyed by the tab's pty id; chunks go out on the ACP chats' channel
 * (`chat:chunks`) under `cliViewKey(ptyId)`, so the renderer's chat store
 * serves both.
 *
 * - `cliChat:open`       → everything so far (and starts following the tab); null = no conversation.
 * - `cliChat:prompt`     → type a prompt into the tab; `{ error }` when it can't.
 * - `cliChat:cancel`     → Esc.
 * - `cliChat:permission` → answer a request the PermissionRequest hook filed.
 * - `cliChat:answer`     → answer Claude's question (AskUserQuestion).
 * - `cliChat:setMode`    → switch Claude's permission mode (Shift+Tab, read off its screen).
 * - `cliChat:dialogKey`  → press a key of a dialog no hook reports (a picker, the folder's trust).
 * - `cliChat:editQueue`  → take Claude's queued prompts back to edit them (↑, then the box cleared).
 * - `cliChat:release`    → this window no longer shows the chat (main stops
 *   following a tab no window shows).
 */
import { claudeSessionIdForPty } from '../../../src/main/agent-resume';
import { isTrustedSender } from '../../../src/main/ipc-util';
import { parseImages } from './chat-ipc';
import { MAX_CLI_PROMPT } from './claude-cli-chat';
import type { CliChatsApi } from './cli-chat-router';
import type { IpcRegistrar } from '../../../src/main/pro-ipc';

const CHANNELS = [
  'cliChat:open',
  'cliChat:prompt',
  'cliChat:cancel',
  'cliChat:permission',
  'cliChat:answer',
  'cliChat:release',
  'cliChat:setMode',
  'cliChat:dialogKey',
  'cliChat:editQueue',
] as const;

function isPtyId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 200 && claudeSessionIdForPty(value) !== null;
}

/**
 * Reading a conversation is open to any trusted window; typing into the tab,
 * stopping it and answering for it only to the window that drives the tab
 * (`mayDrive` - the terminal IPC's own rule).
 */
export function registerCliChatIpc(
  chats: CliChatsApi,
  mayDrive: (ptyId: string, wcId: number) => boolean,
  ipc: IpcRegistrar,
): () => void {
  const watched = new Set<number>();
  ipc.handle('cliChat:open', async (event, ptyId: unknown) => {
    if (!isTrustedSender(event) || !isPtyId(ptyId)) return null;
    const wcId = event.sender.id;
    if (!watched.has(wcId)) {
      // A closed or reloaded-away window shows nothing any more.
      watched.add(wcId);
      const sender = event.sender;
      const forget = (): void => {
        if (!watched.delete(wcId)) return;
        sender.off('did-start-navigation', onNavigate);
        sender.off('render-process-gone', forget);
        chats.releaseViewer(String(wcId));
      };
      // A reload keeps the id but not the page: what it watched is let go -
      // the new page opens what it shows again (review, 2026-10-06).
      const onNavigate = (details: { isMainFrame: boolean; isSameDocument: boolean }): void => {
        if (details.isMainFrame && !details.isSameDocument) forget();
      };
      sender.on('did-start-navigation', onNavigate);
      sender.on('render-process-gone', forget);
      sender.once('destroyed', forget);
    }
    const chunks = await chats.open(ptyId, String(wcId));
    return chunks ? { chunks } : null;
  });
  ipc.handle('cliChat:release', (event, ptyId: unknown) => {
    if (!isTrustedSender(event) || !isPtyId(ptyId)) return false;
    chats.release(ptyId, String(event.sender.id));
    return true;
  });
  ipc.handle(
    'cliChat:prompt',
    async (event, ptyId: unknown, text: unknown, rawImages: unknown = []) => {
      if (!isTrustedSender(event) || !isPtyId(ptyId) || typeof text !== 'string') {
        return { error: 'invalid request' };
      }
      if (text.length > MAX_CLI_PROMPT) return { error: 'The prompt is too long.' };
      const images = parseImages(rawImages);
      if (!images)
        return { error: 'Images must be PNG, JPEG, GIF or WebP, at most 8, ~3.75 MB each.' };
      if (!mayDrive(ptyId, event.sender.id)) {
        return { error: 'This window does not show that terminal.' };
      }
      return chats.prompt(ptyId, text, images);
    },
  );
  ipc.handle(
    'cliChat:answer',
    async (event, ptyId: unknown, requestId: unknown, answers: unknown) => {
      if (
        !isTrustedSender(event) ||
        !isPtyId(ptyId) ||
        typeof requestId !== 'string' ||
        !/^\d{1,10}$/.test(requestId) ||
        !answers ||
        typeof answers !== 'object' ||
        Array.isArray(answers) ||
        !mayDrive(ptyId, event.sender.id)
      ) {
        return false;
      }
      return chats.answer(ptyId, requestId, answers as Record<string, string>);
    },
  );
  ipc.handle('cliChat:setMode', async (event, ptyId: unknown, modeId: unknown) => {
    if (
      !isTrustedSender(event) ||
      !isPtyId(ptyId) ||
      typeof modeId !== 'string' ||
      !mayDrive(ptyId, event.sender.id)
    ) {
      return { error: 'invalid request' };
    }
    return chats.setMode(ptyId, modeId);
  });
  ipc.handle('cliChat:dialogKey', async (event, ptyId: unknown, keyId: unknown) => {
    if (
      !isTrustedSender(event) ||
      !isPtyId(ptyId) ||
      typeof keyId !== 'string' ||
      keyId.length > 32 ||
      !mayDrive(ptyId, event.sender.id)
    ) {
      return { error: 'invalid request' };
    }
    return chats.dialogKey(ptyId, keyId);
  });
  ipc.handle('cliChat:editQueue', async (event, ptyId: unknown) => {
    if (!isTrustedSender(event) || !isPtyId(ptyId) || !mayDrive(ptyId, event.sender.id)) {
      return { error: 'invalid request' };
    }
    return chats.editQueue(ptyId);
  });
  ipc.handle('cliChat:cancel', async (event, ptyId: unknown) => {
    if (!isTrustedSender(event) || !isPtyId(ptyId) || !mayDrive(ptyId, event.sender.id)) {
      return false;
    }
    return chats.cancel(ptyId);
  });
  ipc.handle(
    'cliChat:permission',
    async (event, ptyId: unknown, requestId: unknown, optionId: unknown) => {
      if (
        !isTrustedSender(event) ||
        !isPtyId(ptyId) ||
        typeof requestId !== 'string' ||
        !/^\d{1,10}$/.test(requestId) ||
        (optionId !== null && typeof optionId !== 'string') ||
        !mayDrive(ptyId, event.sender.id)
      ) {
        return false;
      }
      return chats.respond(ptyId, requestId, optionId);
    },
  );
  return () => {
    for (const channel of CHANNELS) ipc.removeHandler(channel);
  };
}
