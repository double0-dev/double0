import { describe, expect, it } from 'vitest';
import {
  cleanSourcePath,
  decodeDataUrlMap,
  decodeVlq,
  originalPosition,
  parseUserFrame,
  sourceMappingUrl,
} from './source-map';

describe('parseUserFrame', () => {
  it('skips React and dependency frames and takes the component', () => {
    const stack = [
      'Error: react-stack-top-frame',
      '    at exports.jsxDEV (http://localhost:5173/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=1:250:30)',
      '    at CheckoutButton (http://localhost:5173/src/components/checkout-button.tsx?t=17:42:7)',
      '    at Object.react_stack_bottom_frame (http://localhost:5173/node_modules/.vite/deps/react-dom_client.js?v=1:17424:20)',
    ].join('\n');
    expect(parseUserFrame(stack)).toEqual({
      url: 'http://localhost:5173/src/components/checkout-button.tsx?t=17',
      line: 42,
      column: 7,
    });
  });

  it('reads anonymous frames and webpack-internal urls', () => {
    expect(
      parseUserFrame(
        'Error\n    at webpack-internal:///(app-pages-browser)/./src/app/page.tsx:12:9',
      ),
    ).toEqual({
      url: 'webpack-internal:///(app-pages-browser)/./src/app/page.tsx',
      line: 12,
      column: 9,
    });
  });

  it('returns null when every frame is the framework', () => {
    expect(
      parseUserFrame(
        'Error\n    at x (http://localhost:3000/_next/static/chunks/node_modules/next/dist/a.js:1:1)',
      ),
    ).toBeNull();
  });
});

describe('decodeVlq', () => {
  it('decodes the classic examples', () => {
    expect(decodeVlq('AAAA')).toEqual([0, 0, 0, 0]);
    expect(decodeVlq('AACA')).toEqual([0, 0, 1, 0]);
    expect(decodeVlq('D')).toEqual([-1]);
    expect(decodeVlq('gB')).toEqual([16]);
  });
});

describe('originalPosition', () => {
  // Generated line 1: col 0 -> a.tsx 1:1. Generated line 2: col 0 -> a.tsx 3:1,
  // col 4 -> a.tsx 3:5 ("AACA" = +1 line, then "IAAI" = +4 gen col, +4 src col).
  const map = { version: 3, sources: ['src/a.tsx'], mappings: 'AAAA;AAEA,IAAI' };

  it('finds the closest segment at or before the column', () => {
    expect(originalPosition(map, 1, 1)).toEqual({ source: 'src/a.tsx', line: 1, column: 1 });
    expect(originalPosition(map, 2, 3)).toEqual({ source: 'src/a.tsx', line: 3, column: 1 });
    expect(originalPosition(map, 2, 9)).toEqual({ source: 'src/a.tsx', line: 3, column: 5 });
  });

  it('applies sourceRoot to relative sources', () => {
    expect(originalPosition({ ...map, sourceRoot: 'app/' }, 1, 1)?.source).toBe('app/src/a.tsx');
  });

  it('follows an index map section', () => {
    const index = { version: 3, sections: [{ offset: { line: 10, column: 0 }, map }] };
    expect(originalPosition(index, 12, 9)).toEqual({ source: 'src/a.tsx', line: 3, column: 5 });
  });

  it('returns null outside the mappings or for garbage', () => {
    expect(originalPosition(map, 9, 1)).toBeNull();
    expect(originalPosition(null, 1, 1)).toBeNull();
    expect(originalPosition({ mappings: 1 }, 1, 1)).toBeNull();
  });
});

describe('sourceMappingUrl / decodeDataUrlMap', () => {
  it('takes the last annotation and decodes an inline map', () => {
    const json = JSON.stringify({ version: 3, sources: ['x.ts'], mappings: 'AAAA' });
    const data = `data:application/json;base64,${Buffer.from(json).toString('base64')}`;
    const code = `// a\n//# sourceMappingURL=old.map\nfoo()\n//# sourceMappingURL=${data}\n`;
    expect(sourceMappingUrl(code)).toBe(data);
    expect(decodeDataUrlMap(data)).toEqual(JSON.parse(json));
    expect(sourceMappingUrl('no map')).toBeNull();
    expect(decodeDataUrlMap('data:application/json;base64,@@@')).toBeNull();
  });
});

describe('cleanSourcePath', () => {
  it('strips bundler prefixes down to a repo path', () => {
    expect(cleanSourcePath('webpack://_N_E/./src/app/page.tsx?abc')).toBe('src/app/page.tsx');
    expect(cleanSourcePath('turbopack:///[project]/src/app/page.tsx')).toBe('src/app/page.tsx');
    expect(cleanSourcePath('./src/a.tsx')).toBe('src/a.tsx');
    expect(cleanSourcePath('http://localhost:5173/src/a.tsx?t=1')).toBe('src/a.tsx');
    expect(cleanSourcePath('http://localhost:5173/@fs/Users/emmaw/acme/lib/b.ts')).toBe(
      '/Users/emmaw/acme/lib/b.ts',
    );
    expect(cleanSourcePath('/Users/emmaw/acme/src/a.tsx')).toBe('/Users/emmaw/acme/src/a.tsx');
  });
});
