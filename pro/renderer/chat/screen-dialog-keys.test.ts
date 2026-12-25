import { describe, expect, it } from 'vitest';
import { dialogKeyFor } from './screen-dialog-keys';

const MODEL = {
  title: 'Select model',
  lines: [],
  choices: [
    { id: 'choice:1', label: 'Opus 5.5', selected: true },
    { id: 'choice:2', label: 'Haiku 5.5', selected: false },
  ],
  keys: [
    { id: 'up', label: '↑' },
    { id: 'down', label: '↓' },
    { id: 'enter', label: 'Set as default (Enter)' },
    { id: 'esc', label: 'Cancel (Esc)' },
    { id: 'char:s', label: 'Use this session only (s)' },
  ],
};
const key = (
  k: string,
  mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean }> = {},
) => ({
  key: k,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  ...mods,
});

describe('dialogKeyFor', () => {
  it('maps the keys the dialog takes: arrows, Enter, Esc, choice digits, hint letters', () => {
    expect(dialogKeyFor(key('ArrowDown'), MODEL)).toBe('down');
    expect(dialogKeyFor(key('Enter'), MODEL)).toBe('enter');
    expect(dialogKeyFor(key('Escape'), MODEL)).toBe('esc');
    expect(dialogKeyFor(key('2'), MODEL)).toBe('choice:2');
    expect(dialogKeyFor(key('s'), MODEL)).toBe('char:s');
  });

  it('leaves alone what the dialog does not take - and every Cmd / Alt combination', () => {
    expect(dialogKeyFor(key('3'), MODEL)).toBeNull();
    expect(dialogKeyFor(key('x'), MODEL)).toBeNull();
    expect(dialogKeyFor(key(' '), MODEL)).toBeNull();
    expect(dialogKeyFor(key('ArrowLeft'), MODEL)).toBeNull();
    // ⇧⌘Arrow is the focus walk.
    expect(dialogKeyFor(key('ArrowDown', { metaKey: true }), MODEL)).toBeNull();
    expect(dialogKeyFor(key('a', { ctrlKey: true }), MODEL)).toBeNull();
    expect(
      dialogKeyFor(key('a', { ctrlKey: true }), {
        ...MODEL,
        keys: [...MODEL.keys, { id: 'ctrl+a', label: 'Show all projects (Ctrl+A)' }],
      }),
    ).toBe('ctrl+a');
  });
});
