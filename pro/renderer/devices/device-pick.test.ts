import { describe, expect, it } from 'vitest';
import type { DeviceUiNodeWire } from '../../preload/devices';
import { cropRect, formatDevicePick, hitTest, nodeName, pickNodes } from './device-pick';

const f = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

const tree: DeviceUiNodeWire = {
  role: 'Application',
  label: 'Acme',
  frame: f(0, 0, 1, 1),
  children: [
    {
      role: 'Group',
      label: 'Login',
      frame: f(0.1, 0.4, 0.8, 0.3),
      children: [
        {
          role: 'TextField',
          label: 'Email',
          id: 'email',
          value: 'emmaw@example.com',
          frame: f(0.15, 0.45, 0.7, 0.06),
        },
        // A bare container the same size as the button: the button must win.
        {
          role: 'Other',
          frame: f(0.15, 0.6, 0.7, 0.06),
          children: [
            {
              role: 'Button',
              label: 'Sign in',
              id: 'login_button',
              frame: f(0.15, 0.6, 0.7, 0.06),
            },
          ],
        },
      ],
    },
    { role: 'Button', label: 'Below', frame: f(0.1, 1.2, 0.2, 0.05) },
  ],
};

describe('pickNodes and hitTest', () => {
  const nodes = pickNodes(tree);

  it('keeps on-screen nodes with their named parents', () => {
    const field = nodes.find((n) => n.node.id === 'email');
    expect(field?.path).toEqual(['Application "Acme"', 'Group "Login"']);
    // Scrolled below the screen: nothing to point at.
    expect(nodes.some((n) => n.node.label === 'Below')).toBe(false);
  });

  it('picks the smallest named element under the pointer, never the whole window', () => {
    expect(hitTest(nodes, { x: 0.5, y: 0.63 })?.node.label).toBe('Sign in');
    expect(hitTest(nodes, { x: 0.5, y: 0.47 })?.node.id).toBe('email');
    expect(hitTest(nodes, { x: 0.12, y: 0.42 })?.node.label).toBe('Login');
    // Only the window there: a pick of "the app" says nothing.
    expect(hitTest(nodes, { x: 0.02, y: 0.02 })).toBeNull();
  });
});

describe('formatDevicePick', () => {
  it('names the element, where it is, what holds it and what the user wants', () => {
    const pick = hitTest(pickNodes(tree), { x: 0.5, y: 0.63 })!;
    const text = formatDevicePick({
      device: 'iPhone 17',
      pick,
      comment: ' Make it bigger ',
      withImage: true,
    });
    expect(text).toContain('On iPhone 17, the user points at this element [image 1]:');
    expect(text).toContain('- Button "Sign in" id=login_button');
    expect(text).toContain('- at 15% from the left and 60% from the top, 70% wide and 6% tall');
    expect(text).toContain('- inside: Application "Acme" > Group "Login"');
    expect(text.endsWith('Make it bigger')).toBe(true);
  });

  it('asks the agent to look when there is no comment, and drops the image note without one', () => {
    const pick = hitTest(pickNodes(tree), { x: 0.5, y: 0.47 })!;
    const text = formatDevicePick({ device: 'Small Phone', pick, comment: '', withImage: false });
    expect(text).not.toContain('[image');
    expect(text).toContain('value="emmaw@example.com"');
    expect(text.endsWith('Look at this element.')).toBe(true);
  });
});

describe('nodeName and cropRect', () => {
  it('names by label, else by id', () => {
    expect(nodeName({ role: 'Button', label: 'Pay' })).toBe('Button "Pay"');
    expect(nodeName({ role: 'ImageButton', id: 'mic' })).toBe('ImageButton id=mic');
  });

  it('crops in canvas pixels with a little room, never past the edges', () => {
    expect(cropRect(f(0.5, 0.5, 0.25, 0.25), { width: 1000, height: 2000 }, 0)).toEqual({
      sx: 500,
      sy: 1000,
      sw: 250,
      sh: 500,
    });
    const edge = cropRect(f(0, 0, 0.1, 0.1), { width: 100, height: 100 });
    expect(edge.sx).toBe(0);
    expect(edge.sy).toBe(0);
  });
});
