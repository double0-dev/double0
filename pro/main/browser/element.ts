/**
 * The element a user picked in a browser tab, as it travels to the agent.
 * The picker script collects a
 * raw object inside the page; `sanitizePick` turns it into this shape in main
 * - a page can tamper with what the script returns, so nothing is trusted:
 * every field is type-checked, clamped to a budget and scrubbed of secrets.
 *
 * Pure, shared with the renderer (types only there).
 */

import { parseUserFrame } from './source-map';

export type ElementRect = { x: number; y: number; width: number; height: number };

/** Where the element's JSX / template lives, as precise as we could resolve. */
export type ElementSource = { file: string; line: number; column?: number };

/** A generated-code location still to be mapped back through source maps. */
export type GeneratedFrame = { url: string; line: number; column: number };

export type BrowserElement = {
  /** The page, with query and hash removed. */
  url: string;
  /**
   * The iframe document the element is in, query and hash removed - set by
   * main from the frame it picked in, never by the page. Absent: the page.
   */
  frameUrl?: string;
  title: string;
  /**
   * The layout viewport, and how the visual one shows it: `scale` and the
   * offsets map `rect` (page pixels) to the screen - a mobile page without a
   * viewport tag lays out at 980px and is shown zoomed out.
   */
  viewport: {
    width: number;
    height: number;
    dpr: number;
    scale: number;
    offsetX: number;
    offsetY: number;
  };
  /** Shortest selector that matched only this element when it was picked. */
  selector: string;
  /** Ancestors, outermost first, as `tag.class`. */
  path: string[];
  tag: string;
  role?: string;
  /** Accessible name: aria-label, alt, title or the visible text, trimmed. */
  name?: string;
  text?: string;
  html?: string;
  attributes: Record<string, string>;
  /** Viewport coordinates in CSS pixels. */
  rect: ElementRect;
  styles: Record<string, string>;
  /** Framework components around it, innermost first (`CheckoutButton`, `Header`). */
  components: string[];
  source?: ElementSource;
  /** Unresolved: set by the page, consumed (and dropped) by main. */
  frame?: GeneratedFrame;
  /** Shift was held on the click - keep picking. */
  more?: boolean;
};

/**
 * Where an element shows on the page's screen (view pixels): its page-pixel
 * rect through the visual viewport's zoom and pan.
 */
export function screenRect(el: Pick<BrowserElement, 'rect' | 'viewport'>): ElementRect {
  const { scale, offsetX, offsetY } = el.viewport;
  return {
    x: (el.rect.x - offsetX) * scale,
    y: (el.rect.y - offsetY) * scale,
    width: el.rect.width * scale,
    height: el.rect.height * scale,
  };
}

export const LIMITS = {
  text: 500,
  html: 2048,
  name: 120,
  // A shadow-piercing selector (` >>> `) runs longer than one tree's.
  selector: 600,
  attribute: 200,
  attributes: 24,
  path: 5,
  components: 6,
  styles: 16,
  style: 120,
  url: 400,
  title: 200,
} as const;

/** Attributes worth sending; values (and anything else) never leave the page. */
const SAFE_ATTRIBUTES = new Set([
  'id',
  'class',
  'type',
  'name',
  'href',
  'src',
  'alt',
  'role',
  'title',
  'placeholder',
  'for',
  'data-testid',
  'data-test',
  'data-cy',
]);

const isSafeAttribute = (name: string): boolean =>
  SAFE_ATTRIBUTES.has(name) || name.startsWith('aria-');

/**
 * Token-shaped strings: JWTs, provider keys (`sk-…`, `ghp_…`, `xox…-`),
 * long hex or base64 runs. Masked wherever page text is copied.
 */
const SECRET_PATTERNS: RegExp[] = [
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghs|github_pat|glpat|xox[abpr])[-_][A-Za-z0-9_-]{16,}/g,
  /\b[a-f0-9]{32,}\b/gi,
  /\b[A-Za-z0-9+/]{40,}={0,2}/g,
];

/** A credential named in the text (`token=…`, `password: …`): its value goes. */
const NAMED_SECRET =
  /\b((?:access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|password|passwd|api[_-]?key|apikey|auth|session[_-]?id|client[_-]?secret)\s*[=:]\s*)["']?[^\s&"',;]+/gi;

export function redactSecrets(text: string): string {
  let out = text.replace(NAMED_SECRET, '$1[redacted]');
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[redacted]');
  return out;
}

/** A URL without its query and fragment (they carry tokens and ids). */
export function stripUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    return '';
  }
}

const clampStr = (v: unknown, max: number): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  if (!t) return undefined;
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

const round = (v: unknown): number => Math.round(num(v) * 100) / 100;

/** A viewport a page reported, as numbers in range. */
export function sanitizeViewport(raw: unknown): BrowserElement['viewport'] {
  const vp = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    width: round(vp.width),
    height: round(vp.height),
    dpr: round(vp.dpr) || 1,
    scale: Math.min(10, Math.max(0.05, round(vp.scale) || 1)),
    offsetX: round(vp.offsetX),
    offsetY: round(vp.offsetY),
  };
}

/** Validate, clamp and scrub what the picker script returned. Null = not a pick. */
export function sanitizePick(raw: unknown): BrowserElement | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const tag =
    typeof r.tag === 'string' && /^[a-z][a-z0-9-]{0,40}$/i.test(r.tag) ? r.tag.toLowerCase() : null;
  const selector = clampStr(r.selector, LIMITS.selector);
  if (!tag || !selector) return null;

  const scrub = (v: unknown, max: number): string | undefined => {
    const s = clampStr(v, max * 2);
    return s === undefined ? undefined : clampStr(redactSecrets(s), max);
  };

  const attributes: Record<string, string> = {};
  if (typeof r.attributes === 'object' && r.attributes !== null) {
    for (const [k, v] of Object.entries(r.attributes as Record<string, unknown>)) {
      if (Object.keys(attributes).length >= LIMITS.attributes) break;
      const name = k.toLowerCase();
      if (!isSafeAttribute(name) || typeof v !== 'string') continue;
      const value = name === 'href' || name === 'src' ? stripUrl(v) || v.split(/[?#]/)[0] : v;
      const clean = scrub(value, LIMITS.attribute);
      if (clean !== undefined) attributes[name] = clean;
    }
  }

  const styles: Record<string, string> = {};
  if (typeof r.styles === 'object' && r.styles !== null) {
    for (const [k, v] of Object.entries(r.styles as Record<string, unknown>)) {
      if (Object.keys(styles).length >= LIMITS.styles) break;
      if (!/^[a-z-]{1,40}$/.test(k)) continue;
      const clean = clampStr(v, LIMITS.style);
      if (clean !== undefined) styles[k] = clean;
    }
  }

  const strings = (v: unknown, max: number, each: number): string[] =>
    Array.isArray(v)
      ? v
          .map((x) => clampStr(x, each))
          .filter((x): x is string => x !== undefined)
          .slice(0, max)
      : [];

  const rect = (typeof r.rect === 'object' && r.rect !== null ? r.rect : {}) as Record<
    string,
    unknown
  >;

  const out: BrowserElement = {
    url: clampStr(stripUrl(String(r.url ?? '')), LIMITS.url) ?? '',
    title: scrub(r.title, LIMITS.title) ?? '',
    viewport: sanitizeViewport(r.viewport),
    selector,
    path: strings(r.path, LIMITS.path, 80),
    tag,
    attributes,
    rect: {
      x: round(rect.x),
      y: round(rect.y),
      width: round(rect.width),
      height: round(rect.height),
    },
    styles,
    components: strings(r.components, LIMITS.components, 80).filter((c) => /^[\w$.:-]+$/.test(c)),
  };
  const role = clampStr(r.role, 40);
  if (role) out.role = role;
  const name = scrub(r.name, LIMITS.name);
  if (name) out.name = name;
  const text = scrub(r.text, LIMITS.text);
  if (text) out.text = text;
  const html = scrub(r.html, LIMITS.html);
  if (html) out.html = html;

  const src = r.source as Record<string, unknown> | undefined;
  if (
    src &&
    typeof src.file === 'string' &&
    Number.isInteger(src.line) &&
    (src.line as number) > 0
  ) {
    out.source = {
      file: clampStr(src.file, 300) ?? '',
      line: src.line as number,
      ...(Number.isInteger(src.column) ? { column: src.column as number } : {}),
    };
  }
  // React 19's `_debugStack`: the frame is mapped through source maps later.
  if (!out.source && typeof r.stack === 'string') {
    const frame = parseUserFrame(r.stack.slice(0, 8000));
    if (frame && frame.url.length <= 600) out.frame = frame;
  }
  if (r.more === true) out.more = true;
  return out;
}
