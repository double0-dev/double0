import type { InputEntry } from '../../../src/main/terminal-inputs';

/**
 * The status bar's Inputs list over a tab shown as the chat view:
 * the terminal
 * underneath is hidden, so a pick scrolls the CHAT to that prompt instead of
 * walking the terminal. A mounted chat view registers how to jump for its
 * tab's pty; the Inputs list asks here first.
 */
type ChatJump = {
  /** The chat's user prompts, oldest first. */
  prompts: () => string[];
  /** Scroll to (and flash) the n-th user prompt. */
  reveal: (index: number) => void;
};

const jumps = new Map<string, ChatJump>();

export function registerChatJump(ptyId: string, jump: ChatJump): () => void {
  jumps.set(ptyId, jump);
  return () => {
    if (jumps.get(ptyId) === jump) jumps.delete(ptyId);
  };
}

export function hasChatJump(ptyId: string): boolean {
  return jumps.has(ptyId);
}

/**
 * Text as both sides can agree on it: whitespace collapsed, and the notes
 * Claude's transcript adds to a prompt with a pasted image dropped
 * (`[Image: source: <path>]`, `[Image: original WxH, …]`) - the prompt the
 * Inputs list recorded has only the `[Image #N]` the user saw, so every
 * prompt with an image read as not in the chat.
 */
const norm = (text: string) =>
  text
    .replace(/\[Image: (?:source|original)[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Which chat prompt an input is: the same text (the entry holds the input's
 * head, so a prefix match), and among inputs with that text the same
 * occurrence - the third "yes" is the third "yes" prompt. Null when the chat
 * has no such prompt (a shell command, a prompt from before a `/clear`).
 * Pure, for tests.
 */
export function chatPromptIndex(
  entry: InputEntry,
  entries: InputEntry[],
  prompts: string[],
): number | null {
  const head = norm(entry.text);
  if (!head) return null;
  const same = (text: string) => {
    const t = norm(text);
    return t === head || (entry.truncated && t.startsWith(head));
  };
  const nth = entries.filter((e) => e.seq < entry.seq && norm(e.text) === head).length;
  const matches = prompts.flatMap((p, i) => (same(p) ? [i] : []));
  if (matches.length === 0) return null;
  // Fewer chat prompts than inputs (an input before the chat's conversation): the latest.
  return matches[Math.min(nth, matches.length - 1)];
}

/** Scroll the chat to the input; false when no chat shows it. */
export function jumpChatToInput(ptyId: string, entry: InputEntry, entries: InputEntry[]): boolean {
  const jump = jumps.get(ptyId);
  if (!jump) return false;
  const index = chatPromptIndex(entry, entries, jump.prompts());
  if (index === null) return false;
  jump.reveal(index);
  return true;
}

/** Whether the chat over this pty can show the input (the Inputs list's reach). */
export function chatShowsInput(ptyId: string, entry: InputEntry, entries: InputEntry[]): boolean {
  const jump = jumps.get(ptyId);
  return !!jump && chatPromptIndex(entry, entries, jump.prompts()) !== null;
}
