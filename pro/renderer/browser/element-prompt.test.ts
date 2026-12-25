import { describe, expect, it } from 'vitest';
import {
  formatBrowserPrompt,
  relativeSource,
  styleLine,
  type BrowserReviewItem,
} from './element-prompt';
import type { BrowserElement } from '../../main/browser/element';

const el = (over: Partial<BrowserElement> = {}): BrowserElement => ({
  url: 'http://localhost:5173/checkout',
  title: 'Checkout',
  viewport: { width: 393, height: 852, dpr: 3, scale: 1, offsetX: 0, offsetY: 0 },
  selector: 'header [data-testid="pay"]',
  path: [],
  tag: 'button',
  name: 'Pay now',
  attributes: { class: 'btn primary', 'data-testid': 'pay' },
  rect: { x: 0, y: 0, width: 199, height: 40 },
  styles: {
    padding: '8px 12px',
    'font-size': '13px',
    'line-height': '20px',
    'font-weight': '600',
    'font-family': 'Inter',
    'background-color': 'rgb(37, 99, 235)',
  },
  components: ['CheckoutButton', 'Header', 'App', 'Root'],
  source: { file: '/Users/emmaw/acme/src/components/checkout-button.tsx', line: 42, column: 7 },
  ...over,
});

describe('formatBrowserPrompt', () => {
  it('writes tag, name, chain, relative source, selector, styles, comment', () => {
    const items: BrowserReviewItem[] = [
      { id: 'a', kind: 'element', element: el(), image: 'IMG', comment: 'Match the back button' },
    ];
    const { text, images } = formatBrowserPrompt(items, '/Users/emmaw/acme', {
      device: 'iPhone 15',
    });
    expect(text).toBe(
      [
        'UI feedback on http://localhost:5173/checkout (iPhone 15):',
        '',
        '1. <button class="btn primary" data-testid="pay"> "Pay now" - CheckoutButton ← Header ← App',
        '   src/components/checkout-button.tsx:42',
        '   selector: header [data-testid="pay"]',
        '   size 199×40 · padding 8px 12px · font 13px/20px 600 Inter · bg rgb(37, 99, 235)',
        '   → Match the back button [image 1]',
      ].join('\n'),
    );
    expect(images).toEqual(['IMG']);
  });

  it('sends the HTML only when no source was found', () => {
    const items: BrowserReviewItem[] = [
      {
        id: 'a',
        kind: 'element',
        element: el({ source: undefined, html: '<button>\n  Pay</button>' }),
        image: null,
        comment: '',
      },
    ];
    const { text, images } = formatBrowserPrompt(items, null, { device: null });
    expect(text).toContain('html: <button> Pay</button>');
    expect(text).toContain('→ (no comment)');
    expect(text).not.toContain('[image');
    expect(images).toEqual([]);
  });

  it('names each page when the items come from several', () => {
    const items: BrowserReviewItem[] = [
      { id: 'a', kind: 'element', element: el(), image: null, comment: 'x' },
      {
        id: 'b',
        kind: 'element',
        element: el({ url: 'http://localhost:5173/orders' }),
        image: null,
        comment: 'y',
      },
    ];
    const { text } = formatBrowserPrompt(items, null, { device: null });
    expect(text.split('\n')[0]).toBe('UI feedback:');
    expect(text).toContain('page: http://localhost:5173/orders');
  });

  it('formats screenshots and console errors', () => {
    const items: BrowserReviewItem[] = [
      {
        id: 's',
        kind: 'screenshot',
        url: 'http://localhost:5173/',
        title: 'Home',
        image: 'SHOT',
        comment: 'too much space',
      },
      {
        id: 'c',
        kind: 'console',
        url: 'http://localhost:5173/',
        comment: '',
        lines: [
          {
            level: 'error',
            message: 'TypeError: total is undefined',
            source: 'http://localhost:5173/src/a.tsx',
            line: 44,
          },
        ],
      },
    ];
    const { text, images } = formatBrowserPrompt(items, null, { device: null });
    expect(text).toContain('1. Screenshot of Home\n   → too much space [image 1]');
    expect(text).toContain(
      '2. Console errors on http://localhost:5173/:\n   error: TypeError: total is undefined (http://localhost:5173/src/a.tsx:44)',
    );
    expect(images).toEqual(['SHOT']);
  });
});

describe('relativeSource', () => {
  it('strips the agent folder and leaves other paths alone', () => {
    expect(relativeSource('/Users/emmaw/acme/src/a.tsx', '/Users/emmaw/acme/')).toBe('src/a.tsx');
    expect(relativeSource('/Users/emmaw/acmeX/src/a.tsx', '/Users/emmaw/acme')).toBe(
      '/Users/emmaw/acmeX/src/a.tsx',
    );
    expect(relativeSource('src/a.tsx', '/Users/emmaw/acme')).toBe('src/a.tsx');
    expect(relativeSource('src/a.tsx', null)).toBe('src/a.tsx');
  });
});

describe('styleLine', () => {
  it('always gives the size, then only the styles that are set', () => {
    expect(styleLine(el({ styles: {} }))).toBe('size 199×40');
    expect(styleLine(el({ styles: { display: 'flex', gap: '8px' } }))).toBe(
      'size 199×40 · gap 8px · flex',
    );
  });
});
