/**
 * How main puts a `d0` question to the windows and has one of them act on
 * the answer: each
 * window that shows the session in turn until one answers - but a window
 * that let the question run out (the user saw it) ends it, so no second
 * window asks again; and the effect that follows (a launch, a prompt) goes
 * to ONE window, never on to another after a timeout - the first may still
 * be doing it. Pure over the ask it is handed.
 */

/** One ask of one window: its answer, or that it did not answer in time. */
export type RawAsk<W> = (win: W) => Promise<{ timedOut: boolean; value: unknown }>;

/** A question's outcome: the answer and the window that gave it, nobody to ask (null), or no answer. */
export type QuestionOutcome<W, T> = { value: T; win: W } | null | 'unanswered';

export async function askInTurn<W, T>(
  wins: readonly W[],
  ask: RawAsk<W>,
  pick: (answer: unknown) => answer is T,
): Promise<QuestionOutcome<W, T>> {
  for (const win of wins) {
    const r = await ask(win);
    if (r.timedOut) return 'unanswered';
    if (pick(r.value)) return { value: r.value, win };
  }
  return null;
}

/**
 * The effect, asked of `win` alone: its result, or `unknown` when there is
 * no such window or it did not answer in time (it may still act).
 */
export async function actInOne<W, T, U>(
  win: W | undefined,
  ask: RawAsk<W>,
  isResult: (answer: unknown) => answer is T,
  unknown: U,
): Promise<T | U> {
  if (win === undefined) return unknown;
  const r = await ask(win);
  return !r.timedOut && isResult(r.value) ? r.value : unknown;
}
