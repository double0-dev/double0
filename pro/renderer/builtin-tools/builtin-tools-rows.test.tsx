import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

async function mount(stored?: unknown) {
  vi.resetModules();
  window.localStorage.clear();
  if (stored !== undefined)
    window.localStorage.setItem('double0-builtin-tools', JSON.stringify(stored));
  (window as unknown as { api: unknown }).api = {
    builtinTools: { set: vi.fn(async () => ({ ok: true })) },
  };
  const { BuiltinToolsRows } = await import('./builtin-tools-rows');
  render(<BuiltinToolsRows />);
}

beforeEach(() => window.localStorage.clear());

describe('Settings › General › Built-in tools', () => {
  it('shows both switches on and no reload while nothing changed', async () => {
    await mount();
    expect(screen.getByRole('switch', { name: 'Built-in browser' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Device tab' })).toBeChecked();
    expect(screen.queryByRole('button', { name: 'Reload now' })).toBeNull();
  });

  it('offers a reload once a switch differs from what the window booted with', async () => {
    await mount();
    const user = userEvent.setup();
    await user.click(screen.getByRole('switch', { name: 'Device tab' }));
    expect(screen.getByRole('switch', { name: 'Device tab' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Reload now' })).toBeInTheDocument();
    // Turned back to what the window runs: nothing to apply.
    await user.click(screen.getByRole('switch', { name: 'Device tab' }));
    expect(screen.queryByRole('button', { name: 'Reload now' })).toBeNull();
  });

  it('shows a saved choice as the window booted with it', async () => {
    await mount({ browser: false, devices: true });
    expect(screen.getByRole('switch', { name: 'Built-in browser' })).not.toBeChecked();
    expect(screen.queryByRole('button', { name: 'Reload now' })).toBeNull();
  });
});
