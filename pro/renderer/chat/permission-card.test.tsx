import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PermissionCard } from './permission-card';

const request = {
  requestId: '1',
  toolCallId: 't',
  title: 'Run ls',
  options: [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ],
};

describe('PermissionCard', () => {
  it('answers once, however often it is clicked', async () => {
    const onAnswer = vi.fn(() => new Promise<boolean>(() => {}));
    render(<PermissionCard request={request} onAnswer={onAnswer} />);
    const allow = screen.getByRole('button', { name: 'Allow' });
    await userEvent.dblClick(allow);
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(allow).toBeDisabled();
  });

  it('takes clicks again when the answer did not land', async () => {
    const onAnswer = vi.fn(async () => false);
    render(<PermissionCard request={request} onAnswer={onAnswer} />);
    await userEvent.click(screen.getByRole('button', { name: 'Allow' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Allow' })).toBeEnabled());
  });
});
