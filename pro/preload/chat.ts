import { ipcRenderer } from 'electron';
import type { StreamChunk } from '@tanstack/ai';
import type { Catalog } from '../main/agent-chat/agent-catalog';

export type ChatChunksPayload = {
  sessionId: string;
  chunks: StreamChunk[];
  reset?: boolean;
  at?: { epoch: string; from: number };
};

/**
 * The chat sessions' bridges - Pro: `window.api.chat` and
 * `.cliChat`, spread in by `proPreload.bridges`. An app without extensions has neither.
 */

/**
 * Chat sessions (main/agent-chat/chat-ipc.ts):
 * an ACP agent per session, its output as AG-UI chunks. `open` returns the
 * whole log (and brings the agent up); live chunks arrive through `onChunks`
 * for every chat session, routed by id.
 */
export const sessionViewBridge = {
  open: (sessionId: string): Promise<{ chunks: StreamChunk[] } | null> =>
    ipcRenderer.invoke('chat:open', sessionId),
  prompt: (
    sessionId: string,
    text: string,
    images: Array<{ mimeType: string; data: string }> = [],
  ): Promise<{ ok?: boolean; error?: string }> =>
    ipcRenderer.invoke('chat:prompt', sessionId, text, images),
  cancel: (sessionId: string): Promise<boolean> => ipcRenderer.invoke('chat:cancel', sessionId),
  respondPermission: (
    sessionId: string,
    requestId: string,
    optionId: string | null,
  ): Promise<boolean> => ipcRenderer.invoke('chat:permission', sessionId, requestId, optionId),
  setMode: (sessionId: string, modeId: string): Promise<{ ok?: boolean; error?: string }> =>
    ipcRenderer.invoke('chat:setMode', sessionId, modeId),
  setConfig: (
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<{ ok?: boolean; error?: string }> =>
    ipcRenderer.invoke('chat:setConfig', sessionId, configId, value),
  stop: (sessionId: string): Promise<boolean> => ipcRenderer.invoke('chat:stop', sessionId),
  /** What a chat session's terminal tabs are doing - main folds it into the row status. */
  terminalStatus: (
    sessionId: string,
    status: 'active' | 'needs-input' | 'idle',
  ): Promise<boolean> => ipcRenderer.invoke('chat:terminalStatus', sessionId, status),
  /**
   * What chats did while the app was closed - the finished turns and the
   * agents now waiting on the user - for the main window to alert, once.
   */
  awayReport: (): Promise<Array<{ sessionId: string; prev: string; next: string }>> =>
    ipcRenderer.invoke('chat:awayReport'),
  /**
   * Away alerts that came after the report (a remote host's chats, read when
   * it first connected), for the main window to alert.
   */
  onAwayLate: (
    cb: (changes: Array<{ sessionId: string; prev: string; next: string }>) => void,
  ): (() => void) => {
    const listener = (
      _e: unknown,
      changes: Array<{ sessionId: string; prev: string; next: string }>,
    ): void => cb(changes);
    ipcRenderer.on('chat:awayLate', listener);
    return () => {
      ipcRenderer.removeListener('chat:awayLate', listener);
    };
  },
  /** Whether the agents' API keys are stored (the key itself never comes back). */
  apiKeyStatus: (): Promise<{ openai: boolean }> => ipcRenderer.invoke('chat:apiKeyStatus'),
  /** Store (or with null, forget) the OpenAI API key the Codex chat runs on. */
  setApiKey: (provider: 'openai', key: string | null): Promise<{ ok?: boolean; error?: string }> =>
    ipcRenderer.invoke('chat:setApiKey', provider, key),
  /**
   * The ACP agent catalog (registry, cached; bundled list offline). With a
   * host: each agent's state on that host.
   */
  catalog: (refresh = false, hostId: string | null = null): Promise<Catalog | null> =>
    ipcRenderer.invoke('chat:catalog', refresh, hostId),
  /** Install a binary agent (on a host: relayed there); resolves to the command to run it. */
  install: (
    agentId: string,
    hostId: string | null = null,
  ): Promise<{ command: string } | { error: string }> =>
    ipcRenderer.invoke('chat:install', agentId, hostId),
  /**
   * `reset`: main missed events (a daemon socket hiccup) - reload the chat
   * from its log. `at`: a terminal chat's chunks - their conversation and
   * offset in it (chat-state.ts › ChatChunkAt).
   */
  onChunks: (cb: (payload: ChatChunksPayload) => void): (() => void) => {
    const listener = (_e: unknown, payload: ChatChunksPayload): void => cb(payload);
    ipcRenderer.on('chat:chunks', listener);
    return () => {
      ipcRenderer.removeListener('chat:chunks', listener);
    };
  },
};

/**
 * The chat view over a terminal tab's own `claude` (claude-cli-chat.ts):
 * keyed by the tab's pty id; its chunks arrive on `chat.onChunks` under
 * `cli:<ptyId>`.
 */
export const cliChatBridge = {
  open: (ptyId: string): Promise<{ chunks: StreamChunk[] } | null> =>
    ipcRenderer.invoke('cliChat:open', ptyId),
  prompt: (
    ptyId: string,
    text: string,
    images: Array<{ mimeType: string; data: string }> = [],
  ): Promise<{ ok?: boolean; error?: string }> =>
    ipcRenderer.invoke('cliChat:prompt', ptyId, text, images),
  /** Answer Claude's question: question text → the chosen label(s) or the user's words. */
  answer: (ptyId: string, requestId: string, answers: Record<string, string>): Promise<boolean> =>
    ipcRenderer.invoke('cliChat:answer', ptyId, requestId, answers),
  /** Switch the terminal Claude's permission mode. */
  setMode: (ptyId: string, modeId: string): Promise<{ ok?: boolean; error?: string }> =>
    ipcRenderer.invoke('cliChat:setMode', ptyId, modeId),
  /** Press a key of the dialog the terminal's Claude shows (`choice:2`, `enter`, `esc`, ...). */
  dialogKey: (ptyId: string, keyId: string): Promise<{ ok?: boolean; error?: string }> =>
    ipcRenderer.invoke('cliChat:dialogKey', ptyId, keyId),
  /** Take the terminal Claude's queued prompts back, to edit them in the chat. */
  editQueue: (ptyId: string): Promise<{ ok?: boolean; text?: string; error?: string }> =>
    ipcRenderer.invoke('cliChat:editQueue', ptyId),
  /** This window no longer shows the tab's chat. */
  release: (ptyId: string): Promise<boolean> => ipcRenderer.invoke('cliChat:release', ptyId),
  cancel: (ptyId: string): Promise<boolean> => ipcRenderer.invoke('cliChat:cancel', ptyId),
  respondPermission: (
    ptyId: string,
    requestId: string,
    optionId: string | null,
  ): Promise<boolean> => ipcRenderer.invoke('cliChat:permission', ptyId, requestId, optionId),
};
