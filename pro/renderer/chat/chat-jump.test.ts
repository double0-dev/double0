import { describe, expect, it, vi } from 'vitest';
import type { InputEntry } from '../../../src/main/terminal-inputs';
import { chatPromptIndex, chatShowsInput, jumpChatToInput, registerChatJump } from './chat-jump';

let seq = 0;
const input = (text: string, extra: Partial<InputEntry> = {}): InputEntry => ({
  seq: ++seq,
  kind: 'prompt',
  program: 'claude',
  text,
  lines: 1,
  truncated: false,
  at: 0,
  exitCode: null,
  gone: false,
  run: 0,
  ref: null,
  ...extra,
});

describe('chatPromptIndex', () => {
  it('finds the same occurrence of a repeated prompt', () => {
    const entries = [input('yes'), input('fix it'), input('yes')];
    const prompts = ['yes', 'fix it', 'yes'];
    expect(chatPromptIndex(entries[0], entries, prompts)).toBe(0);
    expect(chatPromptIndex(entries[1], entries, prompts)).toBe(1);
    expect(chatPromptIndex(entries[2], entries, prompts)).toBe(2);
  });

  it("matches a long prompt by its head and ignores the chat's whitespace", () => {
    const long = input('add tests for', { truncated: true });
    expect(chatPromptIndex(long, [long], ['add  tests for\nthe parser please'])).toBe(0);
    // Without truncation the whole text must match.
    const exact = input('add tests for');
    expect(chatPromptIndex(exact, [exact], ['add tests for the parser'])).toBeNull();
  });

  it('matches a prompt with a pasted image despite the notes the transcript adds', () => {
    // The transcript carries `[Image: source: …]` after the text; the Inputs
    // list has only what the user typed - such prompts were never reachable.
    const e = input('add a dot [Image #5] like the others');
    const prompts = [
      'add a dot \n\n[Image #5]\n\nlike the others\n[Image: source: /tmp/s/images/5.png]',
    ];
    expect(chatPromptIndex(e, [e], prompts)).toBe(0);
    const big = input('check it');
    expect(
      chatPromptIndex(
        big,
        [big],
        [
          'check it [Image: original 5120x4710, displayed at 2009x1848. Multiply coordinates by 2.55 to map to original image.]',
        ],
      ),
    ).toBe(0);
  });

  it('has nothing to jump to for a prompt the chat does not hold', () => {
    const e = input('before /clear');
    expect(chatPromptIndex(e, [e], ['after'])).toBeNull();
  });
});

describe('jumpChatToInput', () => {
  it('reveals the chat prompt while a chat view shows the pty, else leaves it to the terminal', () => {
    const e = input('deploy');
    expect(jumpChatToInput('pty-1', e, [e])).toBe(false);
    const reveal = vi.fn();
    const off = registerChatJump('pty-1', { prompts: () => ['hi', 'deploy'], reveal });
    expect(chatShowsInput('pty-1', e, [e])).toBe(true);
    expect(jumpChatToInput('pty-1', e, [e])).toBe(true);
    expect(reveal).toHaveBeenCalledWith(1);
    off();
    expect(jumpChatToInput('pty-1', e, [e])).toBe(false);
  });
});
