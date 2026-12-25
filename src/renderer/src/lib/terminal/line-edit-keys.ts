/**
 * macOS line-editing keys for a terminal: ⌘⌫ deletes back to the start of the
 * line, ⌘← / ⌘→ move to its start / end - the keys every macOS text field
 * honours, and the defaults of the common Mac terminals' "natural text
 * editing" sets. xterm itself sends a plain DEL for ⌘⌫ (one character) and
 * nothing at all for ⌘← / ⌘→, because a pty has no ⌘ modifier.
 *
 * Each becomes the readline / zle control byte for the same action, so it
 * works in bash, zsh, fish and in TUIs that follow readline (Claude Code):
 * Ctrl+U (kill to line start; zsh's emacs map kills the whole line), Ctrl+A
 * (line start) and Ctrl+E (line end).
 *
 * ⌥← / ⌥→ / ⌥⌫ move or delete a word, as in every macOS text field. xterm 6
 * sends the modifier-encoded arrows (`ESC [1;3D` / `ESC [1;3C`) for ⌥Arrow,
 * whatever `macOptionIsMeta` says, and zsh's and bash's default keymaps do
 * not bind them, so the shell
 * printed `;3D` / `;3C` at the prompt (2026-11-19). The common Mac terminals
 * send the meta forms instead - `ESC b` / `ESC f` (backward / forward word)
 * and `ESC DEL` (kill the word before the cursor) - which readline, zle, fish
 * and Claude Code all read as word keys. Applied on every screen, full-screen
 * programs included (Claude Code runs on the alternate screen): a vim or tmux
 * `M-Left` binding sees `ESC b`, as under the common Mac terminals' defaults.
 *
 * macOS only: off macOS Ctrl+U / Ctrl+A / Ctrl+E are already the keys, and the
 * Super key belongs to the window manager.
 */

interface KeyLike {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
}

const COMMAND_SEQUENCES: Record<string, string> = {
  Backspace: '\x15', // Ctrl+U
  ArrowLeft: '\x01', // Ctrl+A
  ArrowRight: '\x05', // Ctrl+E
};

const OPTION_SEQUENCES: Record<string, string> = {
  Backspace: '\x1b\x7f', // ESC DEL: backward-kill-word
  ArrowLeft: '\x1bb', // ESC b: backward-word
  ArrowRight: '\x1bf', // ESC f: forward-word
};

/** The bytes to send for a macOS ⌘ / ⌥ line-editing key, or null. */
export function terminalLineEditSequence(event: KeyLike, opts: { mac: boolean }): string | null {
  if (!opts.mac || event.isComposing) return null;
  // Only a bare ⌘ or a bare ⌥: ⇧⌘Arrow is the focus walk, ⌃⌘Arrow and
  // ⌥⌘Arrow are app keys, ⇧⌥Arrow stays a selection-style key for TUIs.
  if (event.ctrlKey || event.shiftKey) return null;
  if (event.metaKey && !event.altKey) return COMMAND_SEQUENCES[event.key] ?? null;
  if (event.altKey && !event.metaKey) return OPTION_SEQUENCES[event.key] ?? null;
  return null;
}
