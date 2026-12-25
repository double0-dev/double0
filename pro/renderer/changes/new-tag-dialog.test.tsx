import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NewTagDialog } from './new-tag-dialog';

/**
 * The tag dialog judges the name as it is typed (git's ref rules + the repo's
 * existing tags) and hands the message along only when there is one - that
 * is what decides annotated vs lightweight in the handler.
 */

/** Radix blanks body pointer-events while the dialog is open. */
const setup = () => userEvent.setup({ pointerEventsCheck: 0 });

function renderDialog(existing: string[] = [], pushRemote: string | null = 'origin') {
  const onCreate = vi.fn();
  render(
    <NewTagDialog
      open
      onOpenChange={() => {}}
      onCreate={onCreate}
      at={{ label: 'main' }}
      existing={existing}
      pushRemote={pushRemote}
    />,
  );
  return {
    onCreate,
    name: screen.getByPlaceholderText('v1.4.0'),
    message: screen.getByPlaceholderText('What this tag marks'),
    create: () => screen.getByRole('button', { name: 'Create tag' }),
  };
}

describe('NewTagDialog', () => {
  beforeEach(() => localStorage.clear());

  it('keeps Create disabled until a name is typed', async () => {
    const user = setup();
    const { name, create } = renderDialog();
    expect(create()).toBeDisabled();
    expect(screen.queryByRole('alert')).toBeNull();

    // paste, not type: a per-character type() into a re-rendering input drops
    // the first keystroke.
    await user.click(name);
    await user.paste('v1.4.0');
    expect(create()).toBeEnabled();
  });

  it('creates a lightweight tag when the message is left empty', async () => {
    const user = setup();
    const { onCreate, name, create } = renderDialog();

    await user.click(name);
    await user.paste(' v1.4.0 ');
    await user.click(create());

    expect(onCreate).toHaveBeenCalledWith('v1.4.0', null, true);
  });

  it('passes the message along for an annotated tag, and Enter in the name submits', async () => {
    const user = setup();
    const { onCreate, name, message } = renderDialog();

    await user.click(message);
    await user.paste('Release 1.4.0: rate limiting');
    await user.click(name);
    await user.paste('v1.4.0');
    await user.keyboard('{Enter}');

    expect(onCreate).toHaveBeenCalledWith('v1.4.0', 'Release 1.4.0: rate limiting', true);
  });

  it('keeps the case the user typed - tags are not branches', async () => {
    const user = setup();
    const { onCreate, name, create } = renderDialog();

    await user.click(name);
    await user.paste('v1.4.0-RC1');
    await user.click(create());

    expect(onCreate).toHaveBeenCalledWith('v1.4.0-RC1', null, true);
  });

  it('says why a name is refused and will not create it', async () => {
    const user = setup();
    const { onCreate, name, create } = renderDialog(['v1.3.0']);

    await user.click(name);
    await user.paste('v1.3.0');
    expect(screen.getByRole('alert')).toHaveTextContent('A tag named v1.3.0 already exists.');
    expect(create()).toBeDisabled();
    await user.keyboard('{Enter}');
    expect(onCreate).not.toHaveBeenCalled();

    await user.clear(name);
    await user.paste('bad name');
    expect(screen.getByRole('alert')).toHaveTextContent('spaces');
    expect(create()).toBeDisabled();
  });
});

/**
 * The "Push to origin" tick: on by default, remembered across dialogs (a user
 * who never wants automatic pushes unticks it once), and absent - never
 * silently true - for a repo without a remote.
 */
describe('NewTagDialog push tick', () => {
  beforeEach(() => localStorage.clear());

  it('creates without pushing once unticked, and remembers that for the next tag', async () => {
    const user = setup();
    const { onCreate, name, create } = renderDialog();
    const tick = screen.getByRole('checkbox', { name: 'Push to origin' });
    expect(tick).toHaveAttribute('aria-checked', 'true');

    await user.click(tick);
    await user.click(name);
    await user.paste('v1.4.0');
    await user.click(create());
    expect(onCreate).toHaveBeenCalledWith('v1.4.0', null, false);

    // A fresh dialog starts from the remembered choice.
    cleanup();
    renderDialog();
    expect(screen.getByRole('checkbox', { name: 'Push to origin' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
  });

  it('hides the tick and never pushes when the repo has no remote', async () => {
    const user = setup();
    localStorage.setItem('double0-tag-push', 'true');
    const { onCreate, name, create } = renderDialog([], null);
    expect(screen.queryByRole('checkbox')).toBeNull();

    await user.click(name);
    await user.paste('v1.4.0');
    await user.click(create());
    expect(onCreate).toHaveBeenCalledWith('v1.4.0', null, false);
  });
});
