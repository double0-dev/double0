import { join } from 'node:path';
import type { AttachedDaemon } from '../../../src/main/daemon/extension-channel';

/** Where this machine's chat logs live (`<userData>/agent-chats`), and the daemon's `--chat-root`. */
export function chatRootOf(userData: string): string {
  return join(userData, 'agent-chats');
}

/**
 * Chats live in this build's daemon only. Another build's daemon still
 * running chats (an update while they worked) stops them: they resume here
 * on the next open. Daemons that predate chats report none.
 */
export function stopChatsOnOtherBuild(daemon: AttachedDaemon): void {
  const running = daemon.welcome.chats;
  if (!daemon.current && typeof running === 'number' && running > 0) {
    daemon.cast('chatStopAll', {});
  }
}
