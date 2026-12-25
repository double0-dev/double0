import type { ChatScreenDialog } from '../../main/agent-chat/chat-state';

/** What a keydown carries that picks a dialog key. */
export type DialogKeyEvent = {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
};

const NAMED: Record<string, string> = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  Enter: 'enter',
  Escape: 'esc',
  ' ': 'space',
  Tab: 'tab',
};

/**
 * The dialog key a keydown on the card presses (claude-screen.ts ›
 * ScreenDialogKey ids), null for one the dialog does not take - that key is
 * left to the page (⇧⌘Arrow's focus walk, Tab out of a dialog without one).
 * Digits pick a numbered choice, a letter its hint names (`s` - "use this
 * session only"), Ctrl+letter likewise. Pure, for tests.
 */
export function dialogKeyFor(e: DialogKeyEvent, dialog: ChatScreenDialog): string | null {
  if (e.metaKey || e.altKey) return null;
  const offered = (id: string) =>
    dialog.keys.some((k) => k.id === id) || dialog.choices.some((c) => c.id === id);
  if (e.ctrlKey) {
    const id = /^[a-z]$/i.test(e.key) ? `ctrl+${e.key.toLowerCase()}` : null;
    return id && offered(id) ? id : null;
  }
  const named = NAMED[e.key];
  if (named) return offered(named) ? named : null;
  if (/^[1-9]$/.test(e.key)) return offered(`choice:${e.key}`) ? `choice:${e.key}` : null;
  if (e.key.length === 1) return offered(`char:${e.key}`) ? `char:${e.key}` : null;
  return null;
}
