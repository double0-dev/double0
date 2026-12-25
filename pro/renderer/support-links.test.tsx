import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SupportRow } from './support-links';

/** Settings › General › Support: where to write, and what leaves this computer. */
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('SupportRow', () => {
  it('opens a mail draft to the support address from the button and the address', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    render(<SupportRow />);
    await userEvent.click(screen.getByRole('button', { name: 'Email us…' }));
    expect(open).toHaveBeenLastCalledWith('mailto:hello@double0.dev');
    open.mockClear();
    await userEvent.click(screen.getByRole('button', { name: 'hello@double0.dev' }));
    expect(open).toHaveBeenLastCalledWith('mailto:hello@double0.dev');
  });

  it('links the privacy policy', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    render(<SupportRow />);
    await userEvent.click(screen.getByRole('button', { name: 'Privacy Policy' }));
    expect(open).toHaveBeenLastCalledWith('https://double0.dev/privacy');
  });
});
