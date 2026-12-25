/**
 * Map a picked element back to the line of source that created it.
 *
 *
 * React 19 dropped `_debugSource`; each fiber carries `_debugStack` instead -
 * an Error captured where the JSX element was created. Its first frame below
 * React's own runtime is the component that rendered the element, but in
 * GENERATED code (Vite's transformed module, a webpack / turbopack chunk), so
 * the frame is mapped through that file's source map. Everything here is
 * pure: fetching the files is the caller's job.
 */

import type { GeneratedFrame } from './element';

/** Frames that belong to React, the bundler or a dependency - never the app's code. */
const FRAMEWORK_FRAME =
  /react-dom|react[-_]jsx|jsx-dev-runtime|jsx-runtime|\/node_modules\/|\/\.vite\/deps\/|\/@vite\/|\/@react-refresh|next\/dist|webpack\/bootstrap|react-server-dom|scheduler/;

/**
 * The first app frame of a stack, e.g. `at CheckoutButton
 * (http://localhost:5173/src/checkout-button.tsx?t=1:42:7)`. Chromium's
 * format only; anonymous frames (`at http://…:1:2`) count too.
 */
export function parseUserFrame(stack: string): GeneratedFrame | null {
  for (const line of stack.split('\n').slice(0, 40)) {
    // Lazy up to the trailing `:line:col` - webpack urls hold parentheses.
    const m = /((?:https?|webpack-internal|file):\/\/\S+?):(\d+):(\d+)\)?$/.exec(line.trim());
    if (!m) continue;
    const url = m[1];
    if (FRAMEWORK_FRAME.test(url)) continue;
    return { url, line: Number(m[2]), column: Number(m[3]) };
  }
  return null;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_INDEX = new Map([...B64].map((c, i) => [c, i]));

/** Decode one source-map segment (base64 VLQ) into its fields. */
export function decodeVlq(segment: string): number[] {
  const out: number[] = [];
  let value = 0;
  let shift = 0;
  for (const ch of segment) {
    const digit = B64_INDEX.get(ch);
    if (digit === undefined) return out;
    value += (digit & 31) << shift;
    if (digit & 32) {
      shift += 5;
      continue;
    }
    out.push(value & 1 ? -(value >>> 1) : value >>> 1);
    value = 0;
    shift = 0;
  }
  return out;
}

type RawMap = {
  version?: number;
  sources?: unknown;
  sourceRoot?: unknown;
  mappings?: unknown;
  sections?: unknown;
};

export type OriginalPosition = { source: string; line: number; column: number };

/**
 * Look up a generated position (1-based line, 1-based column, as stack
 * frames give them) in a parsed source map. Index maps (`sections`) are
 * followed one level deep.
 */
export function originalPosition(
  map: unknown,
  line: number,
  column: number,
): OriginalPosition | null {
  const m = map as RawMap | null;
  if (!m || typeof m !== 'object') return null;
  if (Array.isArray(m.sections)) {
    let chosen: { offset: { line: number; column: number }; map: unknown } | null = null;
    for (const s of m.sections as {
      offset?: { line?: number; column?: number };
      map?: unknown;
    }[]) {
      const off = { line: s.offset?.line ?? 0, column: s.offset?.column ?? 0 };
      if (off.line + 1 < line || (off.line + 1 === line && off.column < column))
        chosen = { offset: off, map: s.map };
    }
    if (!chosen) return null;
    const l = line - chosen.offset.line;
    const c = l === 1 ? column - chosen.offset.column : column;
    return originalPosition(chosen.map, l, c);
  }
  if (typeof m.mappings !== 'string' || !Array.isArray(m.sources)) return null;
  const lines = m.mappings.split(';');
  if (line < 1 || line > lines.length) return null;
  // Source / line / column are deltas carried across every line before ours.
  let src = 0;
  let srcLine = 0;
  let srcCol = 0;
  let best: OriginalPosition | null = null;
  for (let i = 0; i < line; i++) {
    let genCol = 0;
    for (const seg of lines[i].split(',')) {
      if (!seg) continue;
      const f = decodeVlq(seg);
      genCol += f[0] ?? 0;
      if (f.length < 4) continue;
      src += f[1];
      srcLine += f[2];
      srcCol += f[3];
      if (i === line - 1 && genCol <= column - 1) {
        const name = (m.sources as unknown[])[src];
        if (typeof name === 'string')
          best = { source: name, line: srcLine + 1, column: srcCol + 1 };
      }
    }
  }
  if (best && typeof m.sourceRoot === 'string' && m.sourceRoot && !/^[a-z]+:/i.test(best.source)) {
    best = { ...best, source: `${m.sourceRoot.replace(/\/$/, '')}/${best.source}` };
  }
  return best;
}

/** The `sourceMappingURL` a generated file names (its last one), or null. */
export function sourceMappingUrl(code: string): string | null {
  const re = /[#@]\s*sourceMappingURL=([^\s'"*]+)/g;
  let last: string | null = null;
  for (const m of code.matchAll(re)) last = m[1];
  return last;
}

/** Decode a `data:application/json;base64,…` source map. */
export function decodeDataUrlMap(url: string): unknown {
  const m = /^data:application\/json[^,]*?(;base64)?,(.*)$/s.exec(url);
  if (!m) return null;
  try {
    const text = m[1] ? Buffer.from(m[2], 'base64').toString('utf8') : decodeURIComponent(m[2]);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Turn a source-map `sources` entry into a repo path: drop bundler prefixes
 * (`webpack://_N_E/./`, `turbopack:///[project]/`, `/@fs`), a query, and a
 * leading `./`. Absolute paths stay absolute - the renderer makes them
 * relative to the agent's folder.
 */
export function cleanSourcePath(source: string): string {
  let s = source.split('?')[0];
  s = s.replace(/^webpack:\/\/[^/]*\//, '');
  s = s.replace(/^turbopack:\/\/\/\[project\]\//, '');
  s = s.replace(/^file:\/\//, '');
  s = s.replace(/^\/@fs\//, '/');
  if (/^https?:\/\//.test(s)) {
    // A dev server serves the project root at `/`, and files outside it
    // under `/@fs/<absolute path>`.
    try {
      const path = decodeURIComponent(new URL(s).pathname);
      s = path.startsWith('/@fs/') ? path.slice(4) : path.replace(/^\//, '');
    } catch {
      return source;
    }
  }
  s = s.replace(/^(\.\/)+/, '');
  return s;
}
