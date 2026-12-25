/**
 * The chat view over a session daemon's terminals' Claude:
 * `CliChats` driving a `PtyHost` directly -
 * the screen copies fed from the host's own output, a tab a chat starts
 * following seeded from its ring (`peek`, no repaint), and the chunks out as
 * chat events (`cli:<ptyId>`). Pure node: the daemon entry creates it.
 */
import { join } from 'node:path';
import type { PtyHost } from '../../../src/main/pty-host';
import { usageCaptureFileName } from '../usage/agent-usage-model';
import type { ChatHostEvent } from './chat-host';
import { CliChats, cliViewKey } from './claude-cli-chat';
import { ScreenMirrors } from '../../../src/main/agent-screen/screen-mirror';

/**
 * The chat view over this daemon's terminals' Claude, driving its PtyHost
 * directly: the screen copies are fed from the host's own output, and a tab
 * a chat starts following is seeded from its ring (`peek` - no repaint).
 */
export function hostCliChats(
  host: PtyHost,
  recordsDir: string,
  captures: string,
  codexRecordsDir: string | null = null,
) {
  const screens = new ScreenMirrors();
  const listeners = new Set<(ev: ChatHostEvent) => void>();
  const chats = new CliChats({
    recordsDir,
    ...(codexRecordsDir ? { codexRecordsDir } : {}),
    usageFile: (ptyId) => join(captures, usageCaptureFileName(ptyId)),
    emit: (ptyId, chunks, reset, at) => {
      const sessionId = cliViewKey(ptyId);
      const ev: ChatHostEvent = reset
        ? { type: 'chat-reset', sessionId }
        : { type: 'chat-chunks', sessionId, chunks, ...(at ? { at } : {}) };
      for (const l of listeners) l(ev);
    },
    terminal: {
      exists: (id) => host.has(id),
      input: (id, data) => host.input(id, data),
      foregroundBusy: async (id) => host.foregroundBusy(id),
      agentStatus: async (id) => host.agentStatus(id),
      // The app checked which window may drive the tab before calling here.
      mayDrive: () => true,
      screen: (id) => {
        // Resizes reach the host, not the copy: catch up on every read.
        const size = host.size(id);
        if (size) screens.resize(id, size.cols, size.rows);
        return screens.lines(id);
      },
      screenSettled: (id) => screens.settled(id),
      follow: (id) => {
        const snap = host.peek(id);
        if (snap) screens.follow(id, snap);
      },
    },
  });
  host.onEvent((ev) => {
    if (ev.type === 'data') {
      // At the terminal's real size from the first chunk: a copy that
      // started at the default 80x24 parsed a 120-column frame into garbage.
      const size = host.size(ev.id);
      if (size) screens.resize(ev.id, size.cols, size.rows);
      screens.data(ev.id, ev.data);
    } else if (ev.type === 'exit') {
      screens.forget(ev.id);
      // Its shell is gone: so is anything to follow.
      void chats.close(ev.id);
    }
  });
  return {
    chats,
    onEvent: (listener: (ev: ChatHostEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
