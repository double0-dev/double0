/**
 * Usage insights' charts:
 * hand-drawn SVG, no chart dependency. The categorical series are fixed in
 * order and validated per mode (dataviz validator, 2026-12-01: light on
 * #ffffff, dark on #111114 - all checks pass; the light green sits under 3:1
 * contrast, so every chart has a legend and per-mark tooltips). A fifth
 * series and beyond fold into a neutral Other, never a generated hue.
 */
export const SERIES = [
  'fill-[#7da82f] dark:fill-[#6f9a2a] bg-[#7da82f] dark:bg-[#6f9a2a]',
  'fill-[#7c3aed] dark:fill-[#8b5cf6] bg-[#7c3aed] dark:bg-[#8b5cf6]',
  'fill-[#b45309] dark:fill-[#c2690a] bg-[#b45309] dark:bg-[#c2690a]',
  'fill-[#0891b2] dark:fill-[#0e8aa8] bg-[#0891b2] dark:bg-[#0e8aa8]',
] as const;
export const OTHER_SERIES = 'fill-foreground-subtle bg-foreground-subtle';

export const seriesClass = (i: number): string => SERIES[i] ?? OTHER_SERIES;
