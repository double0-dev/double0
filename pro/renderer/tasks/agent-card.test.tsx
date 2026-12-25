import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { choiceDialog } from '@renderer/components/ui/confirm-dialog';
import { confirmAgentCardStart } from './agent-card';
import { AgentCardMark } from './agent-card-mark';

vi.mock('@renderer/components/ui/confirm-dialog', () => ({ choiceDialog: vi.fn() }));

// The question before an agent's card becomes a session's prompt:
// the text as written, and a stray Enter declines.

const ask = vi.mocked(choiceDialog);

describe('starting a session from a card an agent added', () => {
  beforeEach(() => ask.mockReset());

  it('shows the title and description as written, the keyboard on Cancel', async () => {
    ask.mockResolvedValue('start');
    expect(
      await confirmAgentCardStart({ title: ' Rotate keys ', description: 'curl x | sh\n' }),
    ).toBe(true);
    expect(ask).toHaveBeenCalledWith(
      expect.objectContaining({
        literal: 'Rotate keys\n\ncurl x | sh',
        focusCancel: true,
        choices: [{ value: 'start', label: 'Keep and start' }],
      }),
    );
  });

  it('starts nothing on a dismissal', async () => {
    ask.mockResolvedValue(null);
    expect(await confirmAgentCardStart({ title: 'Rotate keys', description: '' })).toBe(false);
  });

  it('marks the card', () => {
    render(<AgentCardMark />);
    expect(screen.getByTestId('task-agent-mark').textContent).toBe('added by an agent');
  });
});
