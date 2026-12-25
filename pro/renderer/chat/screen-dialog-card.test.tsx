import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ScreenDialogCard } from './screen-dialog-card';

afterEach(cleanup);

const MODEL_PICKER = {
  title: 'Select model',
  lines: ['Enter to set as default · s to use this session only · Esc to cancel'],
  choices: [
    { id: 'choice:1', label: 'Opus 5.5 · For complex work', selected: true },
    { id: 'choice:2', label: 'Haiku 5.5 · Fastest for quick answers', selected: false },
  ],
  keys: [
    { id: 'up', label: '↑' },
    { id: 'down', label: '↓' },
    { id: 'enter', label: 'Set as default (Enter)' },
    { id: 'esc', label: 'Cancel (Esc)' },
    { id: 'char:s', label: 'Use this session only (s)' },
  ],
};

describe('ScreenDialogCard', () => {
  it("offers a picker's choices and keys, labelled with what they do there", async () => {
    const onKey = vi.fn<(keyId: string) => Promise<string | null>>(async () => null);
    render(<ScreenDialogCard dialog={MODEL_PICKER} who="Claude" onKey={onKey} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Haiku 5.5 · Fastest for quick answers' }));
    await user.click(screen.getByRole('button', { name: 'Use this session only (s)' }));
    await user.click(screen.getByRole('button', { name: '↓' }));
    expect(onKey.mock.calls.map(([id]) => id)).toEqual(['choice:2', 'char:s', 'down']);
  });

  it('shows why a press did nothing (the dialog moved on)', async () => {
    const onKey = vi.fn(async () => 'The dialog moved on - look again.');
    render(<ScreenDialogCard dialog={MODEL_PICKER} who="Claude" onKey={onKey} />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel (Esc)' }));
    await waitFor(() => expect(screen.getByText('The dialog moved on - look again.')).toBeTruthy());
  });

  it('without a way to press keys, sends the user to the terminal', () => {
    render(
      <ScreenDialogCard dialog={MODEL_PICKER} who="Claude" onShowTerminal={() => undefined} />,
    );
    expect(screen.queryByRole('group', { name: 'Choices' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Answer in the terminal' })).toBeTruthy();
  });

  it('takes the keyboard when it opens and sends the keys in the order pressed', async () => {
    let release!: () => void;
    const first = new Promise<void>((r) => (release = r));
    const pressed: string[] = [];
    const onKey = vi.fn<(keyId: string) => Promise<string | null>>(async (id) => {
      pressed.push(id);
      // The first press is slow (main reads the screen): the rest wait their turn.
      if (pressed.length === 1) await first;
      return null;
    });
    render(<ScreenDialogCard dialog={MODEL_PICKER} who="Claude" onKey={onKey} autoFocus />);
    const card = screen.getByRole('alertdialog');
    expect(document.activeElement).toBe(card);
    const user = userEvent.setup();
    await user.keyboard('{ArrowDown}{ArrowDown}s{Enter}');
    expect(pressed).toEqual(['down']);
    release();
    await waitFor(() => expect(pressed).toEqual(['down', 'down', 'char:s', 'enter']));
  });

  it('never takes focus out of a draft being typed', () => {
    const box = document.createElement('textarea');
    box.value = 'half a thought';
    document.body.appendChild(box);
    box.focus();
    render(
      <ScreenDialogCard dialog={MODEL_PICKER} who="Claude" onKey={async () => null} autoFocus />,
    );
    expect(document.activeElement).toBe(box);
    box.remove();
  });
});
