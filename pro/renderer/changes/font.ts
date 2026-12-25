import type { CSSProperties } from 'react';
import {
  DEFAULT_MONO_CSS,
  createFontStore,
  resolveUiFontCss,
  sanitizeUiFont,
  type UiFontSettings,
} from '@renderer/lib/settings/ui-font-settings';

/** The Changes diff body's base size (px) when it follows no app size. */
export const CHANGES_BASE_FONT_SIZE = 11;

/** Settings › Changes: the diff body's own family + size, independent of the app font. */
export const changesFontSettings = createFontStore<UiFontSettings>(
  'double0-changes-font-v2',
  sanitizeUiFont,
);

/**
 * Style for the Changes *diff body* - the rendered code lines of a file diff
 * (changes-diff.tsx). Independent of the app font: like the terminal and editor,
 * the diff keeps its own font so the app-wide font never reflows the code. The
 * vars are always re-pointed, so descendants using `font-sans`/`font-mono`
 * resolve to it too; the default is the built-in mono at the base size. Apply
 * ONLY to the diff body - everything else in Changes (graph, commit panel, file
 * lists, toolbars, status bar) stays on the app font.
 */
export function useChangesFontStyle(): CSSProperties {
  const { fontFamily, fontSize } = changesFontSettings.useValue();
  const css = resolveUiFontCss(fontFamily) ?? DEFAULT_MONO_CSS;
  return {
    fontFamily: css,
    fontSize: `${fontSize ?? CHANGES_BASE_FONT_SIZE}px`,
    '--font-sans': css,
    '--font-mono': css,
  } as CSSProperties;
}
