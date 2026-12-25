import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { BrowserZoomControl } from './browser-zoom-control';

const stage = { width: 800, height: 600 };

const setup = (zoom = 1) => {
  const onZoom = vi.fn();
  const onReset = vi.fn();
  const view = render(
    <BrowserZoomControl zoom={zoom} stage={stage} onZoom={onZoom} onReset={onReset} />,
  );
  return { onZoom, onReset, ...view };
};

describe('BrowserZoomControl', () => {
  it('zooms a step per click and resets from the level', async () => {
    const { onZoom, onReset } = setup(1.25);
    expect(screen.getByRole('button', { name: 'Reset zoom' })).toHaveTextContent('125%');
    await userEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    await userEvent.click(screen.getByRole('button', { name: 'Zoom out' }));
    expect(onZoom.mock.calls).toEqual([[1], [-1]]);
    await userEvent.click(screen.getByRole('button', { name: 'Reset zoom' }));
    expect(onReset).toHaveBeenCalledOnce();
  });

  it('has nothing to reset at 100% and stops at the ends', () => {
    const { rerender, onZoom, onReset } = setup(1);
    expect(screen.getByRole('button', { name: 'Reset zoom' })).toBeDisabled();
    rerender(<BrowserZoomControl zoom={3} stage={stage} onZoom={onZoom} onReset={onReset} />);
    expect(screen.getByRole('button', { name: 'Zoom in' })).toBeDisabled();
    rerender(<BrowserZoomControl zoom={0.25} stage={stage} onZoom={onZoom} onReset={onReset} />);
    expect(screen.getByRole('button', { name: 'Zoom out' })).toBeDisabled();
  });

  it('starts in the bottom-right corner and follows its grip', () => {
    setup();
    const group = screen.getByRole('group', { name: 'Page zoom' });
    expect(group.style.right).toBe('12px');
    expect(group.style.bottom).toBe('12px');

    fireEvent.pointerDown(screen.getByLabelText('Move zoom controls'), {
      button: 0,
      clientX: 700,
      clientY: 500,
    });
    // The drag is followed by a layer over the page (the webview would take
    // the pointer otherwise) - moving left and up grows both offsets.
    const layer = group.previousElementSibling as HTMLElement;
    fireEvent.pointerMove(layer, { clientX: 600, clientY: 450, buttons: 1 });
    expect(group.style.right).toBe('112px');
    expect(group.style.bottom).toBe('62px');
    fireEvent.pointerUp(layer);
    expect(group.previousElementSibling).toBeNull();

    // Nothing follows the pointer once the drag ended.
    fireEvent.pointerMove(window, { clientX: 100, clientY: 100, buttons: 0 });
    expect(group.style.right).toBe('112px');

    // A double-click on the grip puts it back in the corner.
    fireEvent.doubleClick(screen.getByLabelText('Move zoom controls'));
    expect(group.style.right).toBe('12px');
  });

  it('lets go when the button is released over the control itself', () => {
    // The control sits above the drag layer, so a quick press and release on
    // the grip never reached the layer: the control stuck to the pointer.
    setup();
    const grip = screen.getByLabelText('Move zoom controls');
    const group = screen.getByRole('group', { name: 'Page zoom' });
    fireEvent.pointerDown(grip, { button: 0, clientX: 700, clientY: 500 });
    fireEvent.pointerUp(grip);
    expect(group.previousElementSibling).toBeNull();
  });

  it('lets go when the release happened where it was never seen', () => {
    // Released outside the window: the next move has no button held.
    setup();
    const group = screen.getByRole('group', { name: 'Page zoom' });
    fireEvent.pointerDown(screen.getByLabelText('Move zoom controls'), {
      button: 0,
      clientX: 700,
      clientY: 500,
    });
    const layer = group.previousElementSibling as HTMLElement;
    const before = group.style.right;
    fireEvent.pointerMove(layer, { clientX: 300, clientY: 300, buttons: 0 });
    expect(group.previousElementSibling).toBeNull();
    expect(group.style.right).toBe(before);
  });

  it('lets go when the window loses focus mid-drag', () => {
    setup();
    const group = screen.getByRole('group', { name: 'Page zoom' });
    fireEvent.pointerDown(screen.getByLabelText('Move zoom controls'), { button: 0 });
    fireEvent.blur(window);
    expect(group.previousElementSibling).toBeNull();
  });
});
