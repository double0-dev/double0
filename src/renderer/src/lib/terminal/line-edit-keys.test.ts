import { describe, expect, it } from 'vitest';
import { terminalLineEditSequence } from './line-edit-keys';

const key = (
  k: string,
  mods: Partial<Record<'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey', boolean>> = {},
) => ({
  key: k,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
});

describe('terminalLineEditSequence', () => {
  const mac = { mac: true };

  it('sends Ctrl+U for ⌘⌫ so the line is deleted back to its start', () => {
    expect(terminalLineEditSequence(key('Backspace', { metaKey: true }), mac)).toBe('\x15');
  });

  it('sends Ctrl+A / Ctrl+E for ⌘← / ⌘→ (line start / end)', () => {
    expect(terminalLineEditSequence(key('ArrowLeft', { metaKey: true }), mac)).toBe('\x01');
    expect(terminalLineEditSequence(key('ArrowRight', { metaKey: true }), mac)).toBe('\x05');
  });

  // Both engines send ESC [1;3D for ⌥←, which a default zsh / bash keymap
  // does not bind: the prompt printed ";3D" instead of jumping a word.
  it('sends ESC b / ESC f for ⌥← / ⌥→ so the cursor moves a word', () => {
    expect(terminalLineEditSequence(key('ArrowLeft', { altKey: true }), mac)).toBe('\x1bb');
    expect(terminalLineEditSequence(key('ArrowRight', { altKey: true }), mac)).toBe('\x1bf');
  });

  it('sends ESC DEL for ⌥⌫ so the word before the cursor is deleted', () => {
    expect(terminalLineEditSequence(key('Backspace', { altKey: true }), mac)).toBe('\x1b\x7f');
  });

  it('leaves ⌥ with another modifier and ⌥ on other keys alone', () => {
    expect(
      terminalLineEditSequence(key('ArrowLeft', { altKey: true, shiftKey: true }), mac),
    ).toBeNull();
    expect(
      terminalLineEditSequence(key('ArrowLeft', { altKey: true, ctrlKey: true }), mac),
    ).toBeNull();
    expect(terminalLineEditSequence(key('ArrowUp', { altKey: true }), mac)).toBeNull();
    expect(terminalLineEditSequence(key('b', { altKey: true }), mac)).toBeNull();
  });

  // A ⌫ while an input method composes edits the composition, not the shell line.
  it('leaves keys pressed during an input-method composition alone', () => {
    expect(
      terminalLineEditSequence({ ...key('Backspace', { altKey: true }), isComposing: true }, mac),
    ).toBeNull();
    expect(
      terminalLineEditSequence({ ...key('Backspace', { metaKey: true }), isComposing: true }, mac),
    ).toBeNull();
  });

  it('leaves a plain Backspace and arrow to xterm', () => {
    expect(terminalLineEditSequence(key('Backspace'), mac)).toBeNull();
    expect(terminalLineEditSequence(key('ArrowLeft'), mac)).toBeNull();
  });

  // ⇧⌘Arrow is the workspace focus walk and ⌃⌘Arrow / ⌥⌘Arrow are app keys:
  // claiming them here would type control bytes into the shell instead.
  it('never claims ⌘ combined with another modifier', () => {
    expect(
      terminalLineEditSequence(key('ArrowLeft', { metaKey: true, shiftKey: true }), mac),
    ).toBeNull();
    expect(
      terminalLineEditSequence(key('ArrowRight', { metaKey: true, ctrlKey: true }), mac),
    ).toBeNull();
    expect(
      terminalLineEditSequence(key('ArrowRight', { metaKey: true, altKey: true }), mac),
    ).toBeNull();
    expect(
      terminalLineEditSequence(key('Backspace', { metaKey: true, altKey: true }), mac),
    ).toBeNull();
  });

  it('ignores other ⌘ keys (copy, paste, find stay the app’s)', () => {
    expect(terminalLineEditSequence(key('c', { metaKey: true }), mac)).toBeNull();
    expect(terminalLineEditSequence(key('ArrowUp', { metaKey: true }), mac)).toBeNull();
  });

  it('does nothing off macOS', () => {
    expect(
      terminalLineEditSequence(key('Backspace', { metaKey: true }), { mac: false }),
    ).toBeNull();
    // Off macOS Alt+Arrow is the program's to read (and Ctrl+Arrow moves a word).
    expect(terminalLineEditSequence(key('ArrowLeft', { altKey: true }), { mac: false })).toBeNull();
  });
});
