import { describe, expect, it } from 'vitest';
import { fitTools, NAME_ROOM, TOOL_WIDTH } from './device-tools-fit';

const ORDER = ['back', 'home', 'lock', 'apps', 'select', 'logs'] as const;
const PRIORITY = ['back', 'home', 'logs', 'select', 'apps', 'lock'] as const;
const widthFor = (buttons: number): number => NAME_ROOM + 16 + buttons * TOOL_WIDTH;

describe('fitTools', () => {
  it('shows every button when they fit, with no "more" menu', () => {
    expect(fitTools(ORDER, PRIORITY, widthFor(6))).toEqual({ shown: [...ORDER], overflow: [] });
  });

  it('keeps the most used ones in their own order and moves the rest behind the menu', () => {
    // Room for four slots: three buttons and the "more" button.
    const r = fitTools(ORDER, PRIORITY, widthFor(4));
    expect(r.shown).toEqual(['back', 'home', 'logs']);
    expect(r.overflow).toEqual(['lock', 'apps', 'select']);
  });

  it('moves everything behind the menu in a very narrow pane - the name keeps its room', () => {
    expect(fitTools(ORDER, PRIORITY, 120)).toEqual({ shown: [], overflow: [...ORDER] });
  });

  it('ranks a button the priority does not name last', () => {
    // Room for two buttons and "more": the two the priority names stay.
    const r = fitTools(['home', 'extra', 'back', 'other'], ['back', 'home'], widthFor(3));
    expect(r.shown).toEqual(['home', 'back']);
    expect(r.overflow).toEqual(['extra', 'other']);
  });
});
