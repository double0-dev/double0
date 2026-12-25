import { describe, expect, it } from 'vitest';
import type { UiNode } from './device-backend';
import {
  elementLine,
  onScreen,
  refsOf,
  snapshotText,
  subtreeRefs,
  tapPoint,
  treeFingerprint,
  type RefNode,
} from './ui-tree';

const frame = (x: number, y: number, width = 0.2, height = 0.05) => ({ x, y, width, height });

/** A sign-in screen: unnamed containers around named rows. */
const SCREEN: UiNode = {
  role: 'Application',
  label: 'Acme',
  children: [
    {
      role: 'Group',
      children: [
        {
          role: 'Group',
          children: [
            { role: 'StaticText', label: 'Welcome back', frame: frame(0.1, 0.1) },
            { role: 'TextField', label: 'Email', id: 'login.email', frame: frame(0.1, 0.3) },
          ],
        },
      ],
    },
    {
      role: 'Button',
      label: 'Sign in',
      id: 'Sign in',
      frame: frame(0.1, 0.5),
      children: [{ role: 'Image', id: 'chevron', frame: frame(0.25, 0.5, 0.02, 0.02) }],
    },
  ],
};

const ref = (r: string, node: UiNode, depth = 0): RefNode => ({ ref: r, node, depth });

describe('refsOf', () => {
  it('folds containers with no label, id or value and moves their children up', () => {
    const refs = refsOf(SCREEN);
    expect(refs.map((r) => [r.ref, r.node.role, r.depth])).toEqual([
      ['e1', 'Application', 0],
      // Two unnamed groups in between: the text sits right under the app.
      ['e2', 'StaticText', 1],
      ['e3', 'TextField', 1],
      ['e4', 'Button', 1],
      ['e5', 'Image', 2],
    ]);
  });

  it('numbers refs from e1 in screen order, containers included when named', () => {
    const refs = refsOf({
      role: 'Group',
      children: [{ role: 'Cell', value: '3', children: [{ role: 'StaticText', label: 'Qty' }] }],
    });
    expect(refs.map((r) => `${r.ref}:${r.node.role}`)).toEqual(['e1:Cell', 'e2:StaticText']);
  });

  it('answers nothing for a tree with no named element', () => {
    expect(refsOf({ role: 'Group', children: [{ role: 'Group' }] })).toEqual([]);
  });
});

describe('elementLine', () => {
  it('writes ref, role and quoted label', () => {
    expect(elementLine(ref('e4', { role: 'Button', label: 'Pay now' }))).toBe(
      '[e4] Button "Pay now"',
    );
  });

  it('adds the value and id only when they differ from the label', () => {
    // Repeating the label as id or value would only cost an agent tokens.
    expect(
      elementLine(ref('e1', { role: 'TextField', label: 'Email', value: 'Email', id: 'Email' })),
    ).toBe('[e1] TextField "Email"');
    expect(
      elementLine(
        ref('e1', {
          role: 'TextField',
          label: 'Email',
          value: 'emmaw@example.com',
          id: 'login.email',
        }),
      ),
    ).toBe('[e1] TextField "Email" value="emmaw@example.com" id=login.email');
  });

  it('marks disabled, focused, selected and off-screen elements', () => {
    expect(
      elementLine(
        ref('e2', {
          role: 'Button',
          label: 'Next',
          enabled: false,
          focused: true,
          selected: true,
          frame: frame(0.1, 1.4),
        }),
      ),
    ).toBe('[e2] Button "Next" (disabled) (focused) (selected) (off screen)');
  });

  it('names a missing role Element and shortens a long label', () => {
    const line = elementLine(ref('e1', { role: '', label: 'x'.repeat(200) }));
    expect(line.startsWith('[e1] Element "')).toBe(true);
    expect(line).toContain('...');
    expect(line.length).toBeLessThan(140);
  });

  it('does not mark an element without a frame as off screen', () => {
    expect(elementLine(ref('e1', { role: 'StaticText', label: 'Hi' }))).toBe(
      '[e1] StaticText "Hi"',
    );
  });
});

describe('snapshotText', () => {
  it('indents each line by depth', () => {
    expect(snapshotText(refsOf(SCREEN)).split('\n')).toEqual([
      '[e1] Application "Acme"',
      '  [e2] StaticText "Welcome back"',
      '  [e3] TextField "Email" id=login.email',
      '  [e4] Button "Sign in"',
      '    [e5] Image id=chevron',
    ]);
  });

  it('stops at the cap and says how many elements were left out', () => {
    const refs = Array.from({ length: 10 }, (_, i) =>
      ref(`e${i + 1}`, { role: 'Cell', label: `Row ${i + 1}` }),
    );
    const one = '[e1] Cell "Row 1"'.length + 1;
    const text = snapshotText(refs, one * 3);
    const lines = text.split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[3]).toBe('… 7 more elements (use --root <ref> to read one part)');
  });

  it('says so for an empty tree', () => {
    expect(snapshotText([])).toBe('(no elements with a label or an id on screen)');
  });
});

describe('subtreeRefs', () => {
  it('returns the element and what is under it, depth re-based to 0, refs kept', () => {
    const sub = subtreeRefs(refsOf(SCREEN), 'e4');
    expect(sub?.map((r) => [r.ref, r.depth])).toEqual([
      ['e4', 0],
      ['e5', 1],
    ]);
  });

  it('stops at the next element of the same depth', () => {
    const sub = subtreeRefs(refsOf(SCREEN), 'e2');
    expect(sub?.map((r) => r.ref)).toEqual(['e2']);
  });

  it('answers null for an unknown ref', () => {
    expect(subtreeRefs(refsOf(SCREEN), 'e99')).toBeNull();
  });
});

describe('tapPoint / onScreen', () => {
  it('prefers the activation point over the frame centre', () => {
    // A switch's point is on its knob, not in the middle of its row.
    expect(
      tapPoint({ role: 'Switch', frame: frame(0, 0, 1, 0.1), point: { x: 0.9, y: 0.05 } }),
    ).toEqual({ x: 0.9, y: 0.05 });
    const centre = tapPoint({ role: 'Button', frame: frame(0.2, 0.4, 0.2, 0.1) });
    expect(centre?.x).toBeCloseTo(0.3);
    expect(centre?.y).toBeCloseTo(0.45);
    expect(tapPoint({ role: 'Button' })).toBeNull();
  });

  it('reads an element on screen by its tap point', () => {
    expect(onScreen({ role: 'Cell', frame: frame(0, 0.9, 1, 0.2) })).toBe(true);
    // A row scrolled below the screen keeps its frame.
    expect(onScreen({ role: 'Cell', frame: frame(0, 1.2, 1, 0.1) })).toBe(false);
    expect(onScreen({ role: 'Cell', point: { x: -0.1, y: 0.5 } })).toBe(false);
    expect(onScreen({ role: 'Cell' })).toBe(false);
  });
});

describe('treeFingerprint', () => {
  it('changes with what the screen says, not where it says it', () => {
    const a = refsOf(SCREEN);
    const moved = refsOf({
      ...SCREEN,
      children: SCREEN.children?.map((c) => ({ ...c, frame: frame(0, 0) })),
    });
    expect(treeFingerprint(moved)).toBe(treeFingerprint(a));
    const edited = refsOf({ role: 'TextField', label: 'Email', value: 'emmaw@example.com' });
    expect(treeFingerprint(edited)).not.toBe(
      treeFingerprint(refsOf({ role: 'TextField', label: 'Email' })),
    );
  });
});

describe('refsOf on Android layouts', () => {
  it('folds a layout named by id only and moves its children up', () => {
    // A dozen `FrameLayout id=content` levels buried the buttons an agent looks for.
    for (const role of ['FrameLayout', 'LinearLayout', 'ViewGroup', 'View']) {
      const refs = refsOf({
        role,
        id: 'content',
        children: [{ role: 'Button', label: 'Pay now', id: 'pay_button' }],
      });
      expect(refs.map((r) => [r.ref, r.node.role, r.depth])).toEqual([['e1', 'Button', 0]]);
    }
  });

  it('keeps a layout that carries a label', () => {
    const refs = refsOf({
      role: 'LinearLayout',
      id: 'card',
      label: 'Order 42',
      children: [{ role: 'TextView', label: 'Shipped' }],
    });
    expect(refs.map((r) => [r.ref, r.node.role, r.depth])).toEqual([
      ['e1', 'LinearLayout', 0],
      ['e2', 'TextView', 1],
    ]);
  });

  it('keeps a control that has only an id', () => {
    // An icon button with no description is reachable by its resource id alone.
    const refs = refsOf({
      role: 'FrameLayout',
      children: [{ role: 'ImageButton', id: 'menu_button' }],
    });
    expect(refs.map((r) => [r.ref, r.node.role, r.node.id])).toEqual([
      ['e1', 'ImageButton', 'menu_button'],
    ]);
  });
});
