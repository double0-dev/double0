import type { DeviceUiNodeWire } from '../../preload/devices';

/**
 * Picking an element on a device's screen (the device tab's "Select element",
 * like the browser tab's), pure: which element is under the pointer, where it
 * sits, and the prompt it becomes for the session's agent.
 */

export type PickNode = {
  node: DeviceUiNodeWire;
  frame: { x: number; y: number; width: number; height: number };
  /** Its named parents, outermost first ("Group \"Login\"", …). */
  path: string[];
};

/** A short name for a node: `Button "Sign in"`, `TextField id=email`. */
export function nodeName(n: DeviceUiNodeWire): string {
  const parts = [n.role || 'Element'];
  if (n.label)
    parts.push(JSON.stringify(n.label.length > 80 ? `${n.label.slice(0, 77)}...` : n.label));
  else if (n.id) parts.push(`id=${n.id}`);
  return parts.join(' ');
}

/** Every node with a frame on screen, in tree order, with its named parents. */
export function pickNodes(root: DeviceUiNodeWire): PickNode[] {
  const out: PickNode[] = [];
  const walk = (n: DeviceUiNodeWire, path: string[]): void => {
    const f = n.frame;
    const onScreen =
      !!f &&
      f.width > 0 &&
      f.height > 0 &&
      f.x < 1 &&
      f.y < 1 &&
      f.x + f.width > 0 &&
      f.y + f.height > 0;
    if (f && onScreen) out.push({ node: n, frame: f, path });
    const named = !!(n.label || n.id);
    for (const c of n.children ?? []) walk(c, named ? [...path, nodeName(n)] : path);
  };
  walk(root, []);
  return out;
}

/**
 * The element under a point: the smallest frame that holds it, preferring one
 * with a label or an id (a bare container the size of a button hides the
 * button). A frame that covers nearly the whole screen is never picked - it is
 * the window, not an element.
 */
export function hitTest(nodes: readonly PickNode[], p: { x: number; y: number }): PickNode | null {
  let best: PickNode | null = null;
  let bestScore = Infinity;
  for (const n of nodes) {
    const f = n.frame;
    if (p.x < f.x || p.x > f.x + f.width || p.y < f.y || p.y > f.y + f.height) continue;
    const area = f.width * f.height;
    if (area > 0.9) continue;
    // Unnamed nodes count as a little larger: a named one of the same size wins.
    const score = area * (n.node.label || n.node.id ? 1 : 1.5);
    if (score < bestScore) {
      best = n;
      bestScore = score;
    }
  }
  return best;
}

const pct = (n: number): string => `${Math.round(n * 100)}%`;

/** The prompt an element picked on a device becomes. `[image 1]` is the crop sent beside it. */
export function formatDevicePick(p: {
  device: string;
  pick: PickNode;
  comment: string;
  withImage: boolean;
}): string {
  const n = p.pick.node;
  const f = p.pick.frame;
  const lines = [
    `On ${p.device}, the user points at this element${p.withImage ? ' [image 1]' : ''}:`,
    `- ${nodeName(n)}${n.value && n.value !== n.label ? ` value=${JSON.stringify(n.value)}` : ''}${n.id && n.label ? ` id=${n.id}` : ''}${n.enabled === false ? ' (disabled)' : ''}`,
    `- at ${pct(f.x)} from the left and ${pct(f.y)} from the top, ${pct(f.width)} wide and ${pct(f.height)} tall`,
  ];
  if (p.pick.path.length) lines.push(`- inside: ${p.pick.path.slice(-4).join(' > ')}`);
  const comment = p.comment.trim();
  lines.push('', comment ? comment : 'Look at this element.');
  return lines.join('\n');
}

/** The crop of a frame from a canvas, in canvas pixels (never past its edges). */
export function cropRect(
  frame: { x: number; y: number; width: number; height: number },
  canvas: { width: number; height: number },
  padding = 0.01,
): { sx: number; sy: number; sw: number; sh: number } {
  const x0 = Math.max(0, frame.x - padding);
  const y0 = Math.max(0, frame.y - padding);
  const x1 = Math.min(1, frame.x + frame.width + padding);
  const y1 = Math.min(1, frame.y + frame.height + padding);
  return {
    sx: Math.round(x0 * canvas.width),
    sy: Math.round(y0 * canvas.height),
    sw: Math.max(1, Math.round((x1 - x0) * canvas.width)),
    sh: Math.max(1, Math.round((y1 - y0) * canvas.height)),
  };
}
