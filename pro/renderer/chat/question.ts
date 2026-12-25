/** What one question's answer is so far: picked option labels and/or the user's own words. */
export type QuestionDraft = { picked: string[]; other: string };

/** The answer Claude reads back: the picked labels (", "-joined) and/or the typed text. */
export function answerText(d: QuestionDraft): string {
  return [...d.picked, d.other.trim()].filter(Boolean).join(', ');
}
