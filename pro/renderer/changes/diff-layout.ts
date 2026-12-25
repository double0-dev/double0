/**
 * Horizontal-scroll layout shared by every diff-style line list: the Changes
 * diff (inline mode), the session changes drawer, and the merge view's panes
 * and output.
 *
 * Each row paints its add/del wash as its own background, and a scroll
 * container's block children are only ever as wide as its *client* width -
 * not its scrollable width. So a row shorter than the longest line used to
 * stop painting at the viewport edge, and scrolling right past it exposed the
 * container background (the "green turns white" bug). The rows therefore sit
 * inside one canvas that grows to the widest line (`w-max`) and never shrinks
 * below the viewport (`min-w-full`); block-level rows stretch to the canvas,
 * so every wash spans the full scrollable width.
 *
 * Rows that must stay on screen while scrolling sideways (hunk headers with
 * their actions, fold markers) are pinned instead: `sticky left-0` keeps the
 * left edge at the viewport and `w-[100cqw]` sizes them to the scroll
 * container, which must be declared a query container for the unit to resolve.
 */

/** On the scroll container: makes it the container `100cqw` resolves against. */
export const DIFF_SCROLLER = '@container';

/** On the single wrapper around the rows: as wide as the widest line, never
 * narrower than the viewport. Never apply to a layout that truncates instead
 * of scrolling (split diffs) - the canvas would grow to the untruncated text. */
export const DIFF_CANVAS = 'w-max min-w-full';

/** On a row that must not scroll away sideways (hunk header, fold marker). */
export const DIFF_PINNED = 'sticky left-0 w-[100cqw]';
