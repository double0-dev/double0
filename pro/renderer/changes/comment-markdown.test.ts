import { describe, expect, it } from 'vitest';
import { commentMarkdown } from './comment-markdown';

describe('commentMarkdown', () => {
  it("turns a scanner bot's HTML into Markdown", () => {
    const body = [
      '<img src="https://img.shields.io/badge/Warning-634FD1" height="20px" alt="Remediation recommended">',
      '',
      '4. Date filters fetch the previous day <code>🐞 Bug</code> <code>≡ Correctness</code>',
      '',
      '<pre> <b><i>toQueryDate</i></b> formats the <b><i>Date</i></b> in local time.</pre>',
      '<details><summary>Fix</summary>Use UTC.</details>',
    ].join('\n');
    const md = commentMarkdown(body);
    expect(md).toContain('[Remediation recommended]');
    expect(md).toContain('`🐞 Bug` `≡ Correctness`');
    expect(md).toContain('***toQueryDate*** formats the ***Date*** in local time.');
    expect(md).toContain('**Fix**');
    expect(md).toContain('Use UTC.');
    expect(md).not.toMatch(/<\/?(img|code|pre|b|i|details|summary)\b/);
  });

  it('keeps links to web pages and drops any other target', () => {
    expect(commentMarkdown('<a href="https://example.com/rule">the rule</a>')).toBe(
      '[the rule](https://example.com/rule)',
    );
    expect(commentMarkdown('<a href="javascript:alert(1)">click</a>')).toBe('click');
  });

  it('leaves code exactly as written', () => {
    const fenced = '```tsx\nconst x = <b>{y}</b>;\n```';
    expect(commentMarkdown(`See:\n${fenced}`)).toBe(`See:\n${fenced}`);
    expect(commentMarkdown('Use `<Button>` here.')).toBe('Use `<Button>` here.');
  });

  it('decodes entities and leaves plain Markdown alone', () => {
    expect(commentMarkdown('a &lt; b &amp;&amp; c<br>d')).toBe('a < b && c\nd');
    expect(commentMarkdown('**Nit:** rename `x`.')).toBe('**Nit:** rename `x`.');
  });
});
