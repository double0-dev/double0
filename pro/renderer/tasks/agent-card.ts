import { choiceDialog } from '@renderer/components/ui/confirm-dialog';

/**
 * A card an agent added with `d0 tasks add`:
 * its mark wherever the card shows (the board, the details dialog,
 * the Changes TASKS rows), and the question before its text becomes a new
 * session's prompt - the same relay a planted saved command is, so the user
 * reads it first. The card is the agent's until the user edits it or starts
 * its session.
 */

export const AGENT_CARD_TITLE =
  'Added by an agent - editing it or starting its session makes it yours';

/**
 * Ask before a session starts from an agent's card, its text shown as
 * written. The keyboard starts on Cancel (a stray Enter declines). True =
 * start it (the caller makes the card the user's).
 */
export async function confirmAgentCardStart(card: {
  title: string;
  description: string;
}): Promise<boolean> {
  const answer = await choiceDialog({
    title: 'Start a session from a card an agent added?',
    description:
      "An agent added this card. Its text becomes the new session's prompt; starting it keeps the card as yours.",
    literal: [card.title.trim(), card.description.trim()].filter(Boolean).join('\n\n'),
    choices: [{ value: 'start', label: 'Keep and start' }],
    focusCancel: true,
  });
  return answer === 'start';
}
