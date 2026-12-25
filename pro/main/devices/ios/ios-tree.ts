import type { UiNode } from '../device-backend';

/** A node as the helper's `describe-ui` returns it (frames in points). */
export type IosNode = {
  role?: string;
  label?: string;
  value?: unknown;
  identifier?: string;
  title?: string;
  placeholder?: string;
  frame?: { x: number; y: number; width: number; height: number };
  activationPoint?: { x: number; y: number };
  enabled?: boolean;
  focused?: boolean;
  selected?: boolean;
  children?: IosNode[];
};

const round = (n: number): number => Math.round(n * 10_000) / 10_000;

/**
 * The helper's tree -> the normalized one: frames and tap points 0..1 of the
 * screen, `identifier` as `id`, the title or placeholder as the label when
 * there is none. Pure.
 */
export function normalizeIosTree(node: IosNode, pointWidth: number, pointHeight: number): UiNode {
  const w = pointWidth > 0 ? pointWidth : 1;
  const h = pointHeight > 0 ? pointHeight : 1;
  const walk = (n: IosNode): UiNode => {
    const out: UiNode = { role: (n.role ?? 'Element').replace(/^AX/, '') };
    const label = n.label || n.title || n.placeholder;
    if (label) out.label = label;
    if (n.value !== undefined && n.value !== null && n.value !== '') out.value = String(n.value);
    if (n.identifier) out.id = n.identifier;
    if (n.frame && [n.frame.x, n.frame.y, n.frame.width, n.frame.height].every(Number.isFinite))
      out.frame = {
        x: round(n.frame.x / w),
        y: round(n.frame.y / h),
        width: round(n.frame.width / w),
        height: round(n.frame.height / h),
      };
    if (
      n.activationPoint &&
      Number.isFinite(n.activationPoint.x) &&
      Number.isFinite(n.activationPoint.y)
    )
      out.point = { x: round(n.activationPoint.x / w), y: round(n.activationPoint.y / h) };
    if (n.enabled === false) out.enabled = false;
    if (n.focused) out.focused = true;
    if (n.selected) out.selected = true;
    if (n.children?.length) out.children = n.children.map(walk);
    return out;
  };
  return walk(node);
}
