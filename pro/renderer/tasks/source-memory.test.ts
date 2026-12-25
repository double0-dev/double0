import { describe, expect, it } from 'vitest';
import { decodeSourceMap, encodeSourceMap } from './source-memory';

describe('the tasks board memory codec', () => {
  it('round-trips one choice per project', () => {
    const map = { 'project-1': 'jira', 'project-2': 'local' } as const;
    expect(decodeSourceMap(encodeSourceMap(map))).toEqual(map);
  });

  it('yields an empty map for absent or corrupt storage', () => {
    expect(decodeSourceMap(null)).toEqual({});
    expect(decodeSourceMap('not json')).toEqual({});
    // Valid JSON of the wrong shape - a bare value or an array, not a map.
    expect(decodeSourceMap('"jira"')).toEqual({});
    expect(decodeSourceMap('["jira"]')).toEqual({});
  });

  it('opens a project remembered on the removed All tasks source on the local board', () => {
    // `all` showed the local board itself - dropping the entry would work too,
    // but mapping it keeps the choice explicit and the board unchanged.
    expect(decodeSourceMap(JSON.stringify({ p: 'all' }))).toEqual({ p: 'local' });
  });

  it('drops entries that are not a board source', () => {
    // A stale entry from a renamed source (or hand-edited storage) must not
    // reach the provider as its board state - it would render nothing.
    const raw = JSON.stringify({ ok: 'jira', renamed: 'github', wrong: 5 });
    expect(decodeSourceMap(raw)).toEqual({ ok: 'jira' });
  });
});
