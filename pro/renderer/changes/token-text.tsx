import { memo } from 'react';
import type { HlToken } from './diff-highlight';

/**
 * One code line's text for the Changes surfaces (diff, drawer, merge view):
 * Monaco-colored token spans when available, else the raw text. The `mtk*`
 * classes are styled by the global Monaco theme stylesheet, so the line
 * recolors with the editor theme; unstyled tokens inherit the surrounding
 * row colour (add/del/context, or the merge side). Memoized: token arrays
 * are stable per line, so a row re-rendered for its number or wash keeps
 * its spans.
 */
export const TokenText = memo(function TokenText({
  text,
  tokens,
}: {
  text: string;
  tokens: HlToken[] | undefined;
}) {
  if (!tokens) return <>{text}</>;
  return (
    <>
      {tokens.map((tok, i) => (
        <span key={i} className={tok.className}>
          {tok.text}
        </span>
      ))}
    </>
  );
});
