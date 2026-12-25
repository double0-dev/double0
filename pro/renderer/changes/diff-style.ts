/** The Changes view's diff layout (changes-view.tsx), shared with Pro's settings section. */
export const DIFF_STYLE_KEY = 'double0-changes-diff-style';

export type DiffStyle = 'inline' | 'split';

export const decodeDiffStyle = (raw: string | null): DiffStyle =>
  raw === 'split' ? 'split' : 'inline';
