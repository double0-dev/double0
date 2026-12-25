import { describe, expect, it } from 'vitest';
import { outcomeText } from './outcomes-store';

const o = (over = {}) => ({
  commits: 0,
  added: 0,
  removed: 0,
  branch: 'x',
  request: null,
  ...over,
});

describe('outcomeText', () => {
  // "0 commits · +0 -0" says nothing: a session with no outcome shows none.
  it('says only what came out of the work', () => {
    expect(outcomeText(o())).toBeNull();
    expect(outcomeText(o({ added: 12, removed: 3 }))).toBe('+12 -3');
    expect(outcomeText(o({ commits: 1, added: 4, removed: 0 }))).toBe('1 commit · +4 -0');
    expect(outcomeText(o({ commits: 3, request: { number: 241, url: 'x', draft: true } }))).toBe(
      '3 commits · #241 draft',
    );
    expect(outcomeText(undefined)).toBeNull();
  });
});
