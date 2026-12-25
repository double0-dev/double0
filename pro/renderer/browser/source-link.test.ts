import { describe, expect, it } from 'vitest';
import { addTab, initialLayout, splitPane } from '@renderer/lib/workspace/layout';
import { sourceFilePath, sourceLabel, sourcePlacement } from './source-link';

const SID = 's1';
const browserTab = {
  id: 'b',
  kind: 'browser' as const,
  title: 'Checkout',
  url: 'http://localhost:5173',
};

describe('sourceFilePath', () => {
  it('opens a file inside the session folder, absolute or relative', () => {
    expect(sourceFilePath('/Users/emma/acme/src/button.tsx', '/Users/emma/acme')).toBe(
      '/Users/emma/acme/src/button.tsx',
    );
    expect(sourceFilePath('src/button.tsx', '/Users/emma/acme/')).toBe(
      '/Users/emma/acme/src/button.tsx',
    );
    expect(sourceFilePath('./src/button.tsx', '/Users/emma/acme')).toBe(
      '/Users/emma/acme/src/button.tsx',
    );
    expect(sourceFilePath('src\\button.tsx', 'C:\\acme')).toBe('C:\\acme\\src\\button.tsx');
  });

  it('refuses files outside it, paths climbing out and no folder at all', () => {
    expect(sourceFilePath('/Users/emma/other/x.tsx', '/Users/emma/acme')).toBeNull();
    expect(sourceFilePath('/Users/emma/acme-old/x.tsx', '/Users/emma/acme')).toBeNull();
    expect(sourceFilePath('../secrets/x.ts', '/Users/emma/acme')).toBeNull();
    expect(sourceFilePath('src/../../x.ts', '/Users/emma/acme')).toBeNull();
    expect(sourceFilePath('src/x.ts', null)).toBeNull();
  });
});

describe('sourceLabel', () => {
  it('is the file name and line', () => {
    expect(sourceLabel('/Users/emma/acme/src/checkout-button.tsx', 42)).toBe(
      'checkout-button.tsx:42',
    );
  });
});

describe('sourcePlacement', () => {
  it('splits the browser pane on its left when it is the only pane', () => {
    const one = addTab(initialLayout(SID), `root:${SID}`, browserTab);
    expect(sourcePlacement(one, 'b')).toEqual({ paneId: `root:${SID}`, split: 'left' });
  });

  it('uses the pane to the left of the browser', () => {
    const one = addTab(initialLayout(SID), `root:${SID}`, browserTab);
    const two = splitPane(one, `root:${SID}`, 'right', 'b', { newPaneId: 'right', splitId: 'sp' });
    expect(sourcePlacement(two, 'b')).toEqual({ paneId: `root:${SID}` });
  });

  it('is null for a tab no pane holds', () => {
    expect(sourcePlacement(initialLayout(SID), 'missing')).toBeNull();
  });
});
