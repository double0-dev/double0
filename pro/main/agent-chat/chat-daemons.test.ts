import { describe, expect, it, vi } from 'vitest';
import { stopChatsOnOtherBuild } from './chat-daemons';
import { chatDaemonArgs } from './chat-daemon-args';

vi.mock('../usage/agent-usage', () => ({ usageCapturesDir: () => '/tmp/u/captures' }));

/**
 * Chats live in this build's daemon only:
 * what `onAttach` does for them.
 */
describe('stopChatsOnOtherBuild', () => {
  const daemon = (current: boolean, welcome: Record<string, unknown>) => {
    const cast = vi.fn();
    return { daemon: { current, welcome, cast }, cast };
  };

  it('tells an older daemon still running chats to stop them', () => {
    const { daemon: d, cast } = daemon(false, { chats: 2 });
    stopChatsOnOtherBuild(d);
    expect(cast).toHaveBeenCalledWith('chatStopAll', {});
  });

  it('leaves an older daemon without chats alone, and one that predates chats', () => {
    for (const welcome of [{ chats: 0 }, {}]) {
      const { daemon: d, cast } = daemon(false, welcome);
      stopChatsOnOtherBuild(d);
      expect(cast).not.toHaveBeenCalled();
    }
  });

  it("never stops this build's own chats", () => {
    const { daemon: d, cast } = daemon(true, { chats: 3 });
    stopChatsOnOtherBuild(d);
    expect(cast).not.toHaveBeenCalled();
  });
});

describe('chatDaemonArgs', () => {
  it('passes the chat root and the Claude / Codex records with the captures folder', () => {
    const argv = chatDaemonArgs('/Users/emmaw/Library/double0');
    expect(argv).toEqual([
      '--chat-root',
      '/Users/emmaw/Library/double0/agent-chats',
      '--claude-records',
      expect.stringContaining('claude-sessions'),
      '--usage-captures',
      '/tmp/u/captures',
      '--codex-records',
      expect.stringContaining('codex-sessions'),
    ]);
  });
});
