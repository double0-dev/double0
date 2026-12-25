import { describe, expect, it } from 'vitest';
import { lineDiff } from './line-diff';

const render = (oldText: string, newText: string, context = 3) =>
  lineDiff(oldText, newText, context).hunks.map((h) =>
    h.lines.map((l) => `${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '}${l.text}`),
  );

describe('lineDiff', () => {
  it('shows one changed line with its context and line numbers', () => {
    const before = 'a\nb\nc\nd\ne\n';
    const after = 'a\nb\nC\nd\ne\n';
    expect(render(before, after, 1)).toEqual([[' b', '-c', '+C', ' d']]);
    const d = lineDiff(before, after, 1);
    expect(d).toMatchObject({ added: 1, removed: 1, tooLarge: false });
    expect(d.hunks[0].lines[1]).toMatchObject({ kind: 'del', oldNo: 3 });
    expect(d.hunks[0].lines[2]).toMatchObject({ kind: 'add', newNo: 3 });
  });

  it('splits distant changes into separate hunks', () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
    const after = before.replace('l2', 'X').replace('l17', 'Y');
    expect(render(before, after, 1)).toEqual([
      [' l1', '-l2', '+X', ' l3'],
      [' l16', '-l17', '+Y', ' l18'],
    ]);
  });

  it('treats a new file as all additions and identical text as no hunks', () => {
    expect(render('', 'x\ny\n')).toEqual([['+x', '+y']]);
    expect(lineDiff('same\n', 'same\n').hunks).toEqual([]);
  });

  it('keeps line order for insertions in the middle', () => {
    expect(render('a\nc\n', 'a\nb\nc\n')).toEqual([[' a', '+b', ' c']]);
  });

  it('falls back to whole-file replace for huge inputs instead of hanging', () => {
    const big = (p: string) => Array.from({ length: 3000 }, (_, i) => `${p}${i}`).join('\n');
    const d = lineDiff(big('a'), big('b'));
    expect(d.tooLarge).toBe(true);
    expect(d.added).toBe(3000);
    expect(d.removed).toBe(3000);
  });
});
