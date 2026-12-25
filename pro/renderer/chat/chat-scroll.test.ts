import { describe, expect, it } from 'vitest';
import { scrollTopAfterResize, stickAfterScroll } from './chat-scroll';

describe('scrollTopAfterResize', () => {
  it('keeps a list that follows the stream at the bottom when the composer grows', () => {
    // 1000 px of messages in a 400 px view, at the bottom (600); the box grows
    // by three lines (72 px): without the follow the last 72 px hid under it.
    expect(
      scrollTopAfterResize({
        stuck: true,
        scrollTop: 600,
        scrollHeight: 1000,
        oldHeight: 400,
        newHeight: 328,
      }),
    ).toBe(672);
  });

  it('keeps the line above the composer in place while scrolled up', () => {
    expect(
      scrollTopAfterResize({
        stuck: false,
        scrollTop: 200,
        scrollHeight: 1000,
        oldHeight: 400,
        newHeight: 328,
      }),
    ).toBe(272);
  });

  it('moves the view back down when the composer shrinks after a send', () => {
    expect(
      scrollTopAfterResize({
        stuck: false,
        scrollTop: 272,
        scrollHeight: 1000,
        oldHeight: 328,
        newHeight: 400,
      }),
    ).toBe(200);
  });

  it('never scrolls past either end', () => {
    expect(
      scrollTopAfterResize({
        stuck: false,
        scrollTop: 10,
        scrollHeight: 1000,
        oldHeight: 328,
        newHeight: 400,
      }),
    ).toBe(0);
    expect(
      scrollTopAfterResize({
        stuck: false,
        scrollTop: 650,
        scrollHeight: 1000,
        oldHeight: 400,
        newHeight: 300,
      }),
    ).toBe(700);
    // Messages shorter than the view: nothing to scroll.
    expect(
      scrollTopAfterResize({
        stuck: true,
        scrollTop: 0,
        scrollHeight: 200,
        oldHeight: 400,
        newHeight: 328,
      }),
    ).toBe(0);
  });
});

describe('stickAfterScroll', () => {
  it('lets go of the bottom on the first few pixels the user scrolls up', () => {
    // 6 px up is still inside the slack: by position alone the list stayed
    // stuck and the next re-render yanked it back down.
    expect(
      stickAfterScroll({ stuck: true, byUser: true, movedUp: true, distanceFromBottom: 6 }),
    ).toBe(false);
  });

  it('follows again once the user scrolls back to the bottom', () => {
    expect(
      stickAfterScroll({ stuck: false, byUser: true, movedUp: false, distanceFromBottom: 10 }),
    ).toBe(true);
  });

  it('keeps following when content grows under a list that follows', () => {
    // The app's own scroll event, before the follow catches up.
    expect(
      stickAfterScroll({ stuck: true, byUser: false, movedUp: false, distanceFromBottom: 300 }),
    ).toBe(true);
  });

  it('stays scrolled up while the user scrolls around above the bottom', () => {
    expect(
      stickAfterScroll({ stuck: false, byUser: true, movedUp: false, distanceFromBottom: 300 }),
    ).toBe(false);
  });

  it('never lets go for a scroll the app made upward (a shrinking composer)', () => {
    expect(
      stickAfterScroll({ stuck: true, byUser: false, movedUp: true, distanceFromBottom: 200 }),
    ).toBe(true);
  });
});
