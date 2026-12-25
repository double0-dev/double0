import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Every runtime dependency in package.json is imported somewhere - one nothing uses any more fails here (drop it). */

const ROOT = join(__dirname, '../..');

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') sources(path, out);
    } else if (/\.(ts|tsx|mts|mjs|css)$/.test(entry.name)) {
      out.push(path);
    }
  }
  return out;
}

describe('runtime dependencies', () => {
  it('are each used', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    const files = [
      ...sources(join(ROOT, 'src')),
      ...sources(join(ROOT, 'pro')),
      ...sources(join(ROOT, 'scripts')),
      ...['electron.vite.config.ts', 'vitest.config.ts', 'eslint.config.mjs'].map((f) =>
        join(ROOT, f),
      ),
    ];
    const text = files.map((f) => readFileSync(f, 'utf8')).join('\n');
    const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    const unused = Object.keys(pkg.dependencies).filter(
      (name) => !new RegExp(`['"]${escape(name)}['"/]`).test(text),
    );
    expect(unused).toEqual([]);
  });
});
