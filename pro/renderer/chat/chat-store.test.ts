import { describe, expect, it } from 'vitest';
import type { StreamChunk } from '@tanstack/ai';
import type { UIMessage } from '@tanstack/ai';
import { mergeLogAndLive, nextMessages } from './chat-store';

const c = (delta: string): StreamChunk =>
  ({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta, timestamp: 1 }) as StreamChunk;

describe('mergeLogAndLive', () => {
  it('drops live chunks the log already holds (emitted while chat:open was in flight)', () => {
    expect(mergeLogAndLive([c('a'), c('b'), c('c')], [c('b'), c('c'), c('d')])).toEqual([
      c('a'),
      c('b'),
      c('c'),
      c('d'),
    ]);
  });

  it('appends everything when nothing overlaps', () => {
    expect(mergeLogAndLive([c('a')], [c('b')])).toEqual([c('a'), c('b')]);
    expect(mergeLogAndLive([], [c('a')])).toEqual([c('a')]);
    expect(mergeLogAndLive([c('a')], [])).toEqual([c('a')]);
  });

  it('takes the longest overlap, so repeated identical chunks are not dropped wrongly', () => {
    // log ends "x x", live is "x x y": the whole "x x" is the overlap.
    expect(mergeLogAndLive([c('a'), c('x'), c('x')], [c('x'), c('x'), c('y')])).toEqual([
      c('a'),
      c('x'),
      c('x'),
      c('y'),
    ]);
  });
});

describe('nextMessages', () => {
  const msg = (id: string, text: string): UIMessage =>
    ({ id, role: 'assistant', parts: [{ type: 'text', content: text }] }) as UIMessage;

  it('keeps earlier messages as the same objects while the turn streams (memo rows skip)', () => {
    const live = [msg('u1', 'a'), msg('a1', 'b'), msg('u2', 'c'), msg('a2', 'd')];
    const prev = live.map((m) => ({ ...m, parts: [...m.parts] }));
    const out = nextMessages({
      processor: { getMessages: () => live },
      view: { messages: prev },
      fullRefresh: false,
    });
    expect(out[0]).toBe(prev[0]);
    expect(out[1]).toBe(prev[1]);
    // The turn in flight is copied so React sees its change.
    expect(out[2]).not.toBe(prev[2]);
    expect(out[3]).not.toBe(live[3]);
    expect(out[3]).toEqual(live[3]);
  });

  it('rebuilds everything on a full refresh (the log just loaded)', () => {
    const live = [msg('u1', 'a'), msg('a1', 'b'), msg('u2', 'c')];
    const prev = live.map((m) => ({ ...m }));
    const out = nextMessages({
      processor: { getMessages: () => live },
      view: { messages: prev },
      fullRefresh: true,
    });
    expect(out.every((m, i) => m !== prev[i])).toBe(true);
  });
});
