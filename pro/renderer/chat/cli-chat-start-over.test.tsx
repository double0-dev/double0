import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { StreamChunk, UIMessage } from '@tanstack/ai';
import { stubApi } from '@renderer/test-support';
import { CliChats } from '../../main/agent-chat/claude-cli-chat';
import { resetChatStoreForTests, useChatSession } from './chat-store';

/**
 * A terminal chat starting over (`/clear`) end to end: the real watcher
 * (claude-cli-chat.ts) behind a stubbed IPC that delivers in order but late,
 * as the real one does, and the real chat store. The view reloads on the
 * reset while the new conversation's chunks are already on their way - its
 * open's answer and the live stream overlap. Before chunks carried their
 * place (chat-state.ts › placeLiveChunks) a second watcher on the same tab
 * folded its copy into the same message: `/clear/clear` in one bubble
 * (2026-11-09).
 */

const TAB = '3f0c5a52-8f1e-4a57-9d36-2b8f1a6c7e10';
const PTY = `conversation:${TAB}`;
const line = (entry: object) => `${JSON.stringify(entry)}\n`;
const later = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** What Claude Code 2.1.319 writes at the top of the conversation `/clear` starts. */
const CLEARED =
  line({
    type: 'user',
    isMeta: true,
    uuid: 'c',
    message: { role: 'user', content: '<local-command-caveat>Ran locally.</local-command-caveat>' },
  }) +
  line({
    type: 'user',
    uuid: 'd',
    message: {
      role: 'user',
      content:
        '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>',
    },
  }) +
  line({
    type: 'system',
    subtype: 'local_command',
    uuid: 'e',
    content: '<local-command-stdout></local-command-stdout>',
  });

let cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const c of cleanups) await c();
  cleanups = [];
  resetChatStoreForTests();
});

function setup({ watchers }: { watchers: number }) {
  const dir = mkdtempSync(join(tmpdir(), 'double0-cli-start-over-'));
  const records = join(dir, 'claude-sessions');
  mkdirSync(records);
  const record = join(records, `${TAB}.transcript`);
  const old = join(dir, 'old.jsonl');
  writeFileSync(
    old,
    line({ type: 'user', uuid: 'a', message: { role: 'user', content: 'Rename the pipeline' } }) +
      line({ type: 'system', subtype: 'turn_duration', uuid: 'b' }),
  );
  writeFileSync(record, old);
  type Payload = { sessionId: string; chunks: StreamChunk[]; reset?: boolean };
  let listener: ((p: Payload) => void) | null = null;
  const make = () =>
    new CliChats({
      recordsDir: records,
      pollMs: 7,
      configDirs: () => [],
      // IPC delivers in order, a moment later.
      emit: (_id, chunks, reset, at) => {
        const payload = {
          sessionId: `cli:${PTY}`,
          chunks,
          ...(reset ? { reset } : {}),
          ...(at ? { at } : {}),
        };
        setTimeout(() => listener?.(payload), 0);
      },
      terminal: {
        exists: () => true,
        input: () => {},
        foregroundBusy: async () => true,
        agentStatus: async () => 'idle',
        mayDrive: () => true,
        screen: () => null,
        screenSettled: async () => {},
      },
    });
  const chats = make();
  const others = Array.from({ length: watchers - 1 }, make);
  for (const o of others) void o.open(PTY, 'elsewhere');
  stubApi({
    chat: {
      onChunks: (cb: (p: Payload) => void) => {
        listener = cb;
        return () => {
          listener = null;
        };
      },
    },
    cliChat: {
      open: async (id: string) => {
        await later(3);
        const chunks = await chats.open(id, 'window');
        await later(0);
        return chunks ? { chunks } : null;
      },
      release: async () => true,
    },
  });
  cleanups.push(async () => {
    for (const c of [chats, ...others]) await c.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, record };
}

const texts = (messages: UIMessage[]) =>
  messages.map((m) => m.parts.map((p) => (p.type === 'text' ? p.content : '')).join(''));

describe('a terminal chat that starts over', () => {
  for (const watchers of [1, 2]) {
    it(`shows the new conversation's /clear once (${watchers} watcher${watchers > 1 ? 's' : ''} on the tab)`, async () => {
      const { dir, record } = setup({ watchers });
      const { result } = renderHook(() => useChatSession(`cli:${PTY}`));
      await waitFor(() => expect(texts(result.current.messages)).toEqual(['Rename the pipeline']));
      // The hook records the new transcript first, Claude writes it a moment later.
      const next = join(dir, 'next.jsonl');
      writeFileSync(next, '');
      writeFileSync(record, next);
      await act(async () => {
        await later(20);
        appendFileSync(next, CLEARED);
        await later(250);
      });
      expect(texts(result.current.messages)).toEqual(['/clear']);
    });
  }
});
