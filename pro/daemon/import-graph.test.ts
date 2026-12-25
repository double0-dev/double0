import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('the remote daemon import graph', () => {
  it('reaches nothing but node built-ins, so a host runs it under its own Node', () => {
    // The remote daemon's modules run on a host under the runtime's own Node,
    // beside the launch materialiser: one `electron` import
    // below them would kill the runtime at load. The materialiser's own half
    // of this check is core's (src/main/launch-materialize.test.ts).
    const seen = new Set<string>();
    const bare = new Set<string>();
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = readFileSync(file, 'utf8');
      // Static imports and re-exports, dynamic `import('…')` and `require('…')`;
      // template literals blanked for the second pass (embedded scripts).
      const code = src.replace(/`(?:\\[\s\S]|[^`\\])*`/g, '``');
      const specs = [
        // `import type` is erased at build: it loads nothing.
        ...src.matchAll(/^(?:import|export)\s(?!type\s)[^;]*?from\s+'([^']+)'/gms),
        ...code.matchAll(/\b(?:import|require)\(\s*['"]([^'"]+)['"]\s*\)/g),
      ].map((m) => m[1]);
      for (const spec of specs) {
        if (!spec.startsWith('.')) {
          bare.add(spec);
          continue;
        }
        const base = resolve(dirname(file), spec);
        const next = [`${base}.ts`, join(base, 'index.ts')].find((p) => existsSync(p));
        if (next) visit(next);
      }
    };
    for (const file of ['host-ops.ts', 'host-watch.ts', 'host-usage.ts', 'remote-spawn.ts']) {
      visit(join(__dirname, file));
    }
    expect(seen.size).toBeGreaterThan(5);
    expect([...bare].filter((spec) => !spec.startsWith('node:'))).toEqual([]);
  });
});
