import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QuestionCard } from './question-card';

const one = {
  requestId: '1',
  toolCallId: 't',
  questions: [
    {
      question: 'Which color?',
      header: 'Color',
      multiSelect: false,
      options: [
        { label: 'Red', description: 'warm' },
        { label: 'Blue', description: null },
      ],
    },
  ],
};

describe('QuestionCard', () => {
  it('sends a lone single-choice question on the click', async () => {
    const onAnswer = vi.fn();
    render(<QuestionCard request={one} onAnswer={onAnswer} />);
    await userEvent.click(screen.getByRole('button', { name: /Blue/ }));
    expect(onAnswer).toHaveBeenCalledWith({ 'Which color?': 'Blue' });
  });

  it("takes the user's own words instead", async () => {
    const onAnswer = vi.fn();
    render(<QuestionCard request={one} onAnswer={onAnswer} />);
    await userEvent.type(screen.getByLabelText(/Your own answer/), 'Green{Enter}');
    expect(onAnswer).toHaveBeenCalledWith({ 'Which color?': 'Green' });
  });

  it('collects several picks and every question before sending', async () => {
    const onAnswer = vi.fn();
    render(
      <QuestionCard
        request={{
          ...one,
          questions: [
            { ...one.questions[0], question: 'Colors?', multiSelect: true },
            {
              ...one.questions[0],
              question: 'Size?',
              options: [{ label: 'Big', description: null }],
            },
          ],
        }}
        onAnswer={onAnswer}
      />,
    );
    const send = screen.getByRole('button', { name: 'Send answer' });
    await userEvent.click(screen.getAllByRole('button', { name: /Red/ })[0]);
    await userEvent.click(screen.getAllByRole('button', { name: /Blue/ })[0]);
    expect(send).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: /Big/ }));
    await userEvent.click(send);
    expect(onAnswer).toHaveBeenCalledWith({ 'Colors?': 'Red, Blue', 'Size?': 'Big' });
  });
});
