/** Read off a terminal's active buffer: true while the view sits above its
 * newest line. A full-screen program's alternate screen has no scrollback,
 * so it never reads as scrolled up. */
export function isScrolledUp(buffer: { type: string; baseY: number; viewportY: number }): boolean {
  return buffer.type === 'normal' && buffer.viewportY < buffer.baseY;
}
