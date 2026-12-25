import { beforeEach, describe, expect, it, vi } from 'vitest';
import { highlightHunk, highlightLines, peekHunk } from './diff-highlight';
import { parseUnifiedDiff } from '@renderer/lib/git/diff';

// The Monaco chunk never loads under jsdom; stand in for `colorize` with the
// HTML shape it emits (one <span> run per token, <br/> between lines, a
// trailing <br/>), so the parser is what's under test.
const colorizeText = vi.fn<(text: string, languageId: string) => Promise<string>>();
vi.mock('@renderer/lib/monaco/monaco', () => ({
  colorizeText: (text: string, languageId: string) => colorizeText(text, languageId),
}));

function fakeColorize(text: string): Promise<string> {
  const html = text
    .split('\n')
    .map((line) =>
      line
        .split(' ')
        .map((word, i) => (word ? `<span class="mtk${i + 1}">${word}</span>` : ''))
        .join('<span class="mtk1"> </span>'),
    )
    .join('<br/>');
  return Promise.resolve(html + '<br/>');
}

beforeEach(() => {
  colorizeText.mockReset();
  colorizeText.mockImplementation(fakeColorize);
});

describe('highlightLines', () => {
  it('returns one token run list per line, in document order', async () => {
    const tokens = await highlightLines(['const a', '', 'return a'], 'typescript');
    expect(colorizeText).toHaveBeenCalledWith('const a\n\nreturn a', 'typescript');
    expect(tokens).toEqual([
      [
        { text: 'const', className: 'mtk1' },
        { text: ' ', className: 'mtk1' },
        { text: 'a', className: 'mtk2' },
      ],
      // An empty line still gets a (text-only) run so `tokens[i]` is safe to render.
      [{ text: '' }],
      [
        { text: 'return', className: 'mtk1' },
        { text: ' ', className: 'mtk1' },
        { text: 'a', className: 'mtk2' },
      ],
    ]);
  });

  it('keeps the whole document as one colorize call so multi-line constructs tokenize together', async () => {
    await highlightLines(['/*', ' still a comment', '*/'], 'typescript');
    expect(colorizeText).toHaveBeenCalledTimes(1);
  });

  it('gives up (null) on a pathologically large document instead of tokenizing it', async () => {
    const tokens = await highlightLines(['x'.repeat(250_000)], 'typescript');
    expect(tokens).toBeNull();
    expect(colorizeText).not.toHaveBeenCalled();
  });

  it('gives up (null) when colorizing throws, so callers fall back to plain text', async () => {
    colorizeText.mockRejectedValue(new Error('no tokenizer'));
    expect(await highlightLines(['a'], 'typescript')).toBeNull();
  });
});

describe('highlightHunk', () => {
  it('colors additions and context from the new side and deletions from the old side', async () => {
    const parsed = parseUnifiedDiff(
      [
        'diff --git a/f.ts b/f.ts',
        '--- a/f.ts',
        '+++ b/f.ts',
        '@@ -1,2 +1,2 @@',
        ' keep',
        '-old line',
        '+new line',
        '',
      ].join('\n'),
    );
    const hunk = parsed.hunks[0];
    const map = await highlightHunk(hunk, 'typescript');
    const [keep, del, add] = hunk.lines;
    expect(map.get(keep)).toEqual([{ text: 'keep', className: 'mtk1' }]);
    expect(
      map
        .get(add)
        ?.map((t) => t.text)
        .join(''),
    ).toBe('new line');
    expect(
      map
        .get(del)
        ?.map((t) => t.text)
        .join(''),
    ).toBe('old line');
    // New side first (context + additions), then the old side for the deletion.
    expect(colorizeText.mock.calls.map((c) => c[0])).toEqual(['keep\nnew line', 'keep\nold line']);
  });

  // The Changes diff colors a reopened file from this cache on its first
  // render - without it every click painted plain text, then restyled.
  it('serves a hunk colorized before from the cache, synchronously, without colorizing again', async () => {
    const raw = [
      'diff --git a/g.ts b/g.ts',
      '--- a/g.ts',
      '+++ b/g.ts',
      '@@ -1,2 +1,2 @@',
      ' cached keep',
      '-cached old',
      '+cached new',
      '',
    ].join('\n');
    expect(peekHunk(parseUnifiedDiff(raw).hunks[0], 'typescript')).toBeNull();
    await highlightHunk(parseUnifiedDiff(raw).hunks[0], 'typescript');
    colorizeText.mockClear();

    // A fresh parse (new line objects, as after a reload) still hits.
    const hunk = parseUnifiedDiff(raw).hunks[0];
    const peeked = peekHunk(hunk, 'typescript');
    expect(peeked?.get(hunk.lines[0])).toEqual([
      { text: 'cached', className: 'mtk1' },
      { text: ' ', className: 'mtk1' },
      { text: 'keep', className: 'mtk2' },
    ]);
    expect(
      peeked
        ?.get(hunk.lines[1])
        ?.map((t) => t.text)
        .join(''),
    ).toBe('cached old');
    expect(await highlightHunk(hunk, 'typescript')).toEqual(peeked);
    expect(colorizeText).not.toHaveBeenCalled();
    // Another language is another tokenization.
    expect(peekHunk(hunk, 'javascript')).toBeNull();
  });
});
