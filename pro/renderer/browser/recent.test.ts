import { beforeEach, describe, expect, it } from 'vitest';
import { rememberVisit, resetRecentForTests } from './recent';

const KEY = 'double0-browser-recent';
const saved = (): string[] => JSON.parse(window.localStorage.getItem(KEY) ?? '[]');

describe('recent browser URLs', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetRecentForTests();
  });

  it('keeps newest first, one entry per URL, at most eight', () => {
    for (let i = 0; i < 10; i++) rememberVisit(`http://localhost:${3000 + i}/`);
    rememberVisit('http://localhost:3005/');
    const list = saved();
    expect(list).toHaveLength(8);
    expect(list[0]).toBe('http://localhost:3005/');
    expect(list.filter((u) => u === 'http://localhost:3005/')).toHaveLength(1);
  });

  it('skips file previews and drops credentials before saving', () => {
    rememberVisit('d0-preview://abc/index.html');
    rememberVisit('http://localhost:3000/cb?code=secret&page=2#access_token=x');
    expect(saved()).toEqual(['http://localhost:3000/cb?page=2']);
  });
});
