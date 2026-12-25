/**
 * Text an agent hands `d0` that the user reads later
 * ("text from an agent is shown as text"): a task's title
 * and description, a command a `d0 tab new` tab runs. Such text must read the
 * way it is: a control character (an escape, a carriage return) or an
 * invisible character can make it read other than it is - or carry words
 * nobody sees (the Tags block spells ASCII invisibly, a prompt the user's
 * confirm never shows) - so it is refused, never cleaned up behind the
 * agent's back. One checker for every `d0` verb. Pure.
 */

/**
 * By Unicode property, so a range nobody listed by hand cannot slip through:
 * controls (Cc), format characters (Cf - the direction marks and isolates,
 * zero-width spaces and joiners, the soft hyphen, the Tags block, the
 * interlinear annotations), lone surrogates (Cs), private use (Co),
 * unassigned code points (Cn), the line and paragraph separators (Zl, Zp);
 * plus the blank letters that render as nothing (the Hangul fillers, the
 * empty Braille pattern) and the variation selectors - except U+FE0F, which
 * asks for an emoji's colour form and is part of everyday emoji.
 */
const HIDDEN =
  // eslint-disable-next-line no-misleading-character-class -- the variation selectors are the point: each one is refused on its own
  /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\u115f\u1160\u3164\uffa0\u2800\ufe00-\ufe0e\u{e0100}-\u{e01ef}]/u;

/**
 * Whether `text` carries a character it must not. `allow` names the plain
 * whitespace controls the place takes: a tab in a command, line feeds and
 * tabs in a description; nothing in a one-line title.
 */
export function hasHidden(text: string, allow: { tab?: boolean; newline?: boolean } = {}): boolean {
  let rest = text;
  if (allow.tab) rest = rest.replace(/\t/g, ' ');
  if (allow.newline) rest = rest.replace(/\n/g, ' ');
  return HIDDEN.test(rest);
}

/** One line of text: no line break, no tab, nothing hidden. */
export function hasHiddenInLine(text: string): boolean {
  return hasHidden(text);
}

/**
 * Several lines of text: `\r\n` is read as a line break first (text piped
 * from Windows, or through `--stdin`); line feeds and tabs pass, anything
 * else hidden is refused.
 */
export function normalizeMultiline(text: string): { text: string } | { hidden: true } {
  const unix = text.replace(/\r\n/g, '\n');
  return hasHidden(unix, { tab: true, newline: true }) ? { hidden: true } : { text: unix };
}
