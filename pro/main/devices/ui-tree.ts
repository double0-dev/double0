import type { UiNode } from './device-backend';

/**
 * The screen's accessibility tree for agents,
 * pure: every element worth naming gets a ref (`e12`), and
 * the text an agent reads is one line per element, indented by depth -
 * `[e12] Button "Pay now" id=pay_button` - with containers that carry no
 * label or id folded away (their children move up a level).
 */

export type RefNode = {
  ref: string;
  node: UiNode;
  depth: number;
};

/**
 * Layout containers an Android app names by id only (`FrameLayout
 * id=content`): an id alone does not make one worth a ref - they buried the
 * buttons an agent looks for under a dozen levels of layout.
 */
const LAYOUT_ROLES = new Set([
  'FrameLayout',
  'LinearLayout',
  'RelativeLayout',
  'ConstraintLayout',
  'CoordinatorLayout',
  'ViewGroup',
  'View',
]);

/** A node an agent can name: a label or a value, or an id on anything but a bare layout. */
function named(n: UiNode): boolean {
  if (n.label || n.value) return true;
  return !!n.id && !LAYOUT_ROLES.has(n.role);
}

/** Every named element in screen order, with refs from e1. */
export function refsOf(root: UiNode): RefNode[] {
  const out: RefNode[] = [];
  const walk = (n: UiNode, depth: number): void => {
    const keep = named(n);
    if (keep) out.push({ ref: `e${out.length + 1}`, node: n, depth });
    for (const c of n.children ?? []) walk(c, keep ? depth + 1 : depth);
  };
  walk(root, 0);
  return out;
}

const quote = (s: string): string => JSON.stringify(s.length > 120 ? `${s.slice(0, 117)}...` : s);

/** One element as a line (no indent). */
export function elementLine(r: RefNode): string {
  const n = r.node;
  const parts = [`[${r.ref}]`, n.role || 'Element'];
  if (n.label) parts.push(quote(n.label));
  if (n.value && n.value !== n.label) parts.push(`value=${quote(n.value)}`);
  if (n.id && n.id !== n.label) parts.push(`id=${n.id}`);
  if (n.enabled === false) parts.push('(disabled)');
  if (n.focused) parts.push('(focused)');
  if (n.selected) parts.push('(selected)');
  if (n.frame && !onScreen(n)) parts.push('(off screen)');
  return parts.join(' ');
}

/** The snapshot text, capped at `maxChars` (with a last line saying so). */
export function snapshotText(refs: readonly RefNode[], maxChars = 48 * 1024): string {
  if (refs.length === 0) return '(no elements with a label or an id on screen)';
  const lines: string[] = [];
  let size = 0;
  for (let i = 0; i < refs.length; i++) {
    const line = `${'  '.repeat(Math.min(refs[i].depth, 12))}${elementLine(refs[i])}`;
    if (size + line.length + 1 > maxChars) {
      lines.push(`… ${refs.length - i} more elements (use --root <ref> to read one part)`);
      break;
    }
    lines.push(line);
    size += line.length + 1;
  }
  return lines.join('\n');
}

/** The subtree under `ref` (for `snapshot --root`), with refs kept from the full list. */
export function subtreeRefs(refs: readonly RefNode[], ref: string): RefNode[] | null {
  const i = refs.findIndex((r) => r.ref === ref);
  if (i < 0) return null;
  const base = refs[i].depth;
  const out = [{ ...refs[i], depth: 0 }];
  for (let j = i + 1; j < refs.length && refs[j].depth > base; j++)
    out.push({ ...refs[j], depth: refs[j].depth - base });
  return out;
}

/** The point a tap lands on: the activation point, else the frame's centre. */
export function tapPoint(n: UiNode): { x: number; y: number } | null {
  if (n.point) return n.point;
  if (!n.frame) return null;
  return { x: n.frame.x + n.frame.width / 2, y: n.frame.y + n.frame.height / 2 };
}

/** Whether the element's tap point is on the screen (a scrolled-out row keeps its frame). */
export function onScreen(n: UiNode): boolean {
  const p = tapPoint(n);
  return !!p && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;
}

/** A cheap fingerprint of what the screen says (to tell "changed" without frames). */
export function treeFingerprint(refs: readonly RefNode[]): string {
  return refs.map((r) => `${r.node.role}|${r.node.label ?? ''}|${r.node.value ?? ''}`).join('\n');
}
