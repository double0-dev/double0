import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { NewBranchDialog } from './new-branch-dialog';

/**
 * Branches this app creates are lowercase (see branch-name.ts), and the field
 * shows that as it is typed rather than rewriting the name behind the user's
 * back on submit.
 */

/** Radix blanks body pointer-events while the dialog is open. */
const setup = () => userEvent.setup({ pointerEventsCheck: 0 });

function renderDialog() {
  const onCreate = vi.fn();
  render(<NewBranchDialog open onOpenChange={() => {}} onCreate={onCreate} />);
  return { onCreate, field: screen.getByPlaceholderText('feature/my-branch') };
}

describe('NewBranchDialog', () => {
  it('lowercases the name in the field as it is typed', async () => {
    const user = setup();
    const { field } = renderDialog();

    // paste, not type: a per-character type() into a re-rendering input drops
    // the first keystroke.
    await user.click(field);
    await user.paste('Feature/ABC-123');

    expect(field).toHaveValue('feature/abc-123');
  });

  it('keeps the caret in place when an uppercase letter is typed mid-name', async () => {
    // Lowercasing rewrites the value, and React putting it back moved the
    // caret to the end: editing a prefilled task name, every letter after
    // the uppercase one landed at the end of the name.
    const user = setup();
    const onCreate = vi.fn();
    render(
      <NewBranchDialog
        open
        onOpenChange={() => {}}
        onCreate={onCreate}
        initialName="prod-142-retry-jobs"
      />,
    );
    const field = screen.getByPlaceholderText<HTMLInputElement>('feature/my-branch');
    await user.click(field);
    field.setSelectionRange(9, 9);

    await user.keyboard('Fast-');
    expect(field).toHaveValue('prod-142-fast-retry-jobs');
    expect(field.selectionStart).toBe(14);
  });

  it('creates the branch with the lowercased name', async () => {
    const user = setup();
    const { onCreate, field } = renderDialog();

    await user.click(field);
    await user.paste('Fix Login Redirect');
    await user.click(screen.getByRole('button', { name: 'Create branch' }));

    expect(onCreate).toHaveBeenCalledWith('fix login redirect', true);
  });

  it('keeps slashes - a typed branch is not confined to the flat worktree layout', async () => {
    const user = setup();
    const { onCreate, field } = renderDialog();

    await user.click(field);
    await user.paste('  Feature/My-Branch  ');
    await user.keyboard('{Enter}');

    expect(onCreate).toHaveBeenCalledWith('feature/my-branch', true);
  });
});
