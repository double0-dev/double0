/**
 * What becomes of the open comment box (an element picked, a comment maybe
 * half written) when the page navigates under it - often the agent's doing,
 * a reload or a route change while the user types. It used to be dropped,
 * comment and all (2026-12-04).
 *
 * - `keep`: the same page (a reload, a query or hash change) - the box stays
 *   open where it was, text intact.
 * - `tray`: another page - the element is not on screen any more, so the
 *   comment goes into the session's review, never lost.
 */
export function draftOnNavigate(pickedPageUrl: string, newUrl: string): 'keep' | 'tray' {
  return pageOf(pickedPageUrl) === pageOf(newUrl) ? 'keep' : 'tray';
}

/** The page without query and hash - how picks name it (element.ts). */
function pageOf(url: string): string {
  return url.split(/[?#]/)[0];
}
