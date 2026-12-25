import { describe, expect, it } from 'vitest';
import { normalizeIosTree, type IosNode } from './ios-tree';

describe('normalizeIosTree', () => {
  it('turns frames and the tap point from points into 0..1 of the screen', () => {
    const node: IosNode = {
      role: 'AXButton',
      label: 'Sign in',
      frame: { x: 40, y: 200, width: 120, height: 44 },
      activationPoint: { x: 100, y: 222 },
    };
    expect(normalizeIosTree(node, 400, 800)).toEqual({
      role: 'Button',
      label: 'Sign in',
      frame: { x: 0.1, y: 0.25, width: 0.3, height: 0.055 },
      point: { x: 0.25, y: 0.2775 },
    });
  });

  it('carries the identifier as id and only meaningful values', () => {
    const out = normalizeIosTree(
      {
        role: 'AXTextField',
        identifier: 'login.email',
        value: 'emmaw@example.com',
        children: [
          { role: 'AXStaticText', value: '' },
          { role: 'AXStaticText', value: 0 },
          { role: 'AXStaticText', value: null },
        ],
      },
      400,
      800,
    );
    expect(out.id).toBe('login.email');
    expect(out.value).toBe('emmaw@example.com');
    // An empty string and null are no value; zero is one (a slider at 0).
    expect(out.children?.map((c) => c.value)).toEqual([undefined, '0', undefined]);
  });

  it('falls back to the title, then the placeholder, for a missing label', () => {
    const out = normalizeIosTree(
      {
        role: 'AXGroup',
        children: [
          { role: 'AXButton', title: 'Done' },
          { role: 'AXTextField', placeholder: 'Search' },
          { role: 'AXButton', label: 'Close', title: 'X' },
        ],
      },
      1,
      1,
    );
    expect(out.children?.map((c) => c.label)).toEqual(['Done', 'Search', 'Close']);
  });

  it('drops a frame or tap point that is not finite', () => {
    // A NaN frame sent on to an agent would be a tap at NaN.
    const out = normalizeIosTree(
      {
        role: 'AXButton',
        frame: { x: NaN, y: 0, width: 10, height: 10 },
        activationPoint: { x: 5, y: Infinity },
      },
      100,
      100,
    );
    expect(out.frame).toBeUndefined();
    expect(out.point).toBeUndefined();
  });

  it('strips the AX prefix from roles and names a missing role Element', () => {
    const out = normalizeIosTree({ children: [{ role: 'AXCell' }, { role: 'Image' }] }, 1, 1);
    expect(out.role).toBe('Element');
    expect(out.children?.map((c) => c.role)).toEqual(['Cell', 'Image']);
  });

  it('keeps only the flags that differ from the defaults', () => {
    const out = normalizeIosTree(
      {
        role: 'AXGroup',
        children: [
          { role: 'AXButton', enabled: false, focused: true, selected: true },
          { role: 'AXButton', enabled: true, focused: false, selected: false },
        ],
      },
      1,
      1,
    );
    expect(out.children?.[0]).toEqual({
      role: 'Button',
      enabled: false,
      focused: true,
      selected: true,
    });
    expect(out.children?.[1]).toEqual({ role: 'Button' });
    // No empty children array on a leaf.
    expect(out.children?.[1].children).toBeUndefined();
  });

  it('does not divide by a zero screen size', () => {
    const out = normalizeIosTree(
      { role: 'AXButton', frame: { x: 0.5, y: 0.5, width: 0.1, height: 0.1 } },
      0,
      0,
    );
    expect(out.frame).toEqual({ x: 0.5, y: 0.5, width: 0.1, height: 0.1 });
  });
});
