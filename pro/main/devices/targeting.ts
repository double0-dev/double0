import { elementLine, onScreen, tapPoint, type RefNode } from './ui-tree';

/**
 * Which element an agent means,
 * pure: a ref from its latest snapshot, else an id (exact),
 * else a label (exact, then case- and space-insensitive). Agents are bad at
 * coordinates; this is the one place that turns "the button called Sign in"
 * into a point, and it refuses rather than guesses - several matches, an
 * element scrolled off screen, a disabled one, a ref from an older snapshot.
 */

export type TargetSpec = { ref?: string; id?: string; label?: string };

export type TargetResult =
  { ok: true; point: { x: number; y: number }; node: RefNode } | { ok: false; error: string };

const norm = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase();

function describe(spec: TargetSpec): string {
  if (spec.ref) return spec.ref;
  if (spec.id) return `with id ${spec.id}`;
  return `labelled ${JSON.stringify(spec.label)}`;
}

export function resolveTarget(
  refs: readonly RefNode[],
  spec: TargetSpec,
  opts: { refsFresh: boolean },
): TargetResult {
  let hits: RefNode[];
  if (spec.ref) {
    if (!opts.refsFresh)
      return {
        ok: false,
        error: `${spec.ref} is from an older screen - run \`d0 device snapshot\` again`,
      };
    hits = refs.filter((r) => r.ref === spec.ref);
    if (!hits.length) return { ok: false, error: `no element ${spec.ref} on this screen` };
  } else if (spec.id) {
    hits = refs.filter((r) => r.node.id === spec.id);
  } else if (spec.label) {
    const exact = refs.filter((r) => r.node.label === spec.label);
    hits = exact.length
      ? exact
      : refs.filter((r) => !!r.node.label && norm(r.node.label) === norm(spec.label as string));
  } else return { ok: false, error: 'name an element: a ref, --id or --label' };

  if (hits.length === 0) {
    return {
      ok: false,
      error: `no element ${describe(spec)} on screen - \`d0 device snapshot\` lists what is there`,
    };
  }
  // Several matches: the ones on screen may still be just one.
  const visible = hits.filter((r) => onScreen(r.node));
  if (hits.length > 1 && visible.length !== 1) {
    const list = hits.slice(0, 8).map((r) => `  ${elementLine(r)}`);
    return {
      ok: false,
      error: [
        `${hits.length} elements match ${describe(spec)} - name one by its ref:`,
        ...list,
      ].join('\n'),
    };
  }
  const hit = visible.length === 1 ? visible[0] : hits[0];
  const point = tapPoint(hit.node);
  if (!point) return { ok: false, error: `${elementLine(hit)} has no position on screen` };
  if (!onScreen(hit.node))
    return {
      ok: false,
      error: `${elementLine(hit)} is not on screen - scroll to it first (\`d0 device swipe up\`)`,
    };
  if (hit.node.enabled === false) return { ok: false, error: `${elementLine(hit)} is disabled` };
  return { ok: true, point, node: hit };
}

/** `--at 0.5,0.8` -> a point, refusing pixels and anything out of range. */
export function parseAt(raw: string): { x: number; y: number } | null {
  const m = /^\s*(-?\d*\.?\d+)\s*,\s*(-?\d*\.?\d+)\s*$/.exec(raw);
  if (!m) return null;
  const x = Number(m[1]);
  const y = Number(m[2]);
  if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return null;
  return { x, y };
}
