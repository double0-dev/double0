// The prompt a browser review becomes. Pure.

import type { BrowserElement } from '../../main/browser/element';

export type ConsoleLine = {
  level: 'error' | 'warning';
  message: string;
  source: string;
  line: number;
};

export type BrowserReviewItem =
  | {
      id: string;
      kind: 'element';
      element: BrowserElement;
      /** PNG base64 of the element (cropped), or null when the capture failed. */
      image: string | null;
      comment: string;
    }
  | { id: string; kind: 'screenshot'; url: string; title: string; image: string; comment: string }
  | { id: string; kind: 'console'; url: string; lines: ConsoleLine[]; comment: string };

/** Device the page was looked at on, for the header line. */
export type ReviewContext = { device: string | null };

/**
 * A source path as the agent sees it: relative to the agent's folder when it
 * lies inside, untouched otherwise (already relative to the dev server's root).
 */
export function relativeSource(file: string, agentFolder: string | null): string {
  if (!agentFolder) return file;
  const base = agentFolder.replace(/[\\/]+$/, '');
  if (file === base) return '.';
  if (file.startsWith(`${base}/`) || file.startsWith(`${base}\\`))
    return file.slice(base.length + 1);
  return file;
}

/** `size 199×40 · padding 8px 12px · font 13px/20px 600 Inter · bg rgb(…)` */
export function styleLine(el: BrowserElement): string {
  const s = el.styles;
  const parts = [`size ${Math.round(el.rect.width)}×${Math.round(el.rect.height)}`];
  if (s.padding) parts.push(`padding ${s.padding}`);
  if (s.margin) parts.push(`margin ${s.margin}`);
  if (s.gap) parts.push(`gap ${s.gap}`);
  const size =
    s['font-size'] && s['line-height'] ? `${s['font-size']}/${s['line-height']}` : s['font-size'];
  const font = [size, s['font-weight'], s['font-family']].filter(Boolean).join(' ');
  if (font) parts.push(`font ${font}`);
  if (s.color) parts.push(`color ${s.color}`);
  if (s['background-color']) parts.push(`bg ${s['background-color']}`);
  if (s.border) parts.push(`border ${s.border}`);
  if (s['border-radius'] && s['border-radius'] !== '0px')
    parts.push(`radius ${s['border-radius']}`);
  if (s.display && !['block', 'inline'].includes(s.display)) parts.push(s.display);
  return parts.join(' · ');
}

/** `button` / `div.summary-card` - what a comment box is about. */
export function elementLabel(el: BrowserElement): string {
  const cls = el.attributes.class?.split(/\s+/).find((c) => /^[A-Za-z_-][\w-]{0,30}$/.test(c));
  return el.tag + (cls ? `.${cls}` : '');
}

/** `<button class="btn primary">` with the attributes that identify it. */
export function openingTag(el: BrowserElement): string {
  const attrs = ['id', 'class', 'type', 'name', 'href', 'role', 'data-testid', 'aria-label']
    .filter((k) => el.attributes[k])
    .map((k) => `${k}="${el.attributes[k].slice(0, 80)}"`);
  return `<${el.tag}${attrs.length ? ` ${attrs.join(' ')}` : ''}>`;
}

/**
 * The review as one prompt. Items keep their pick order; each image goes in
 * the same order and is referenced as `[image N]`. Source paths are relative
 * to the agent's folder; the HTML is sent only when no source was found.
 */
export function formatBrowserPrompt(
  items: readonly BrowserReviewItem[],
  agentFolder: string | null,
  context: ReviewContext,
): { text: string; images: string[] } {
  const images: string[] = [];
  const pages = [
    ...new Set(items.map((i) => (i.kind === 'element' ? i.element.url : i.url)).filter(Boolean)),
  ];
  const where = pages.length === 1 ? ` on ${pages[0]}` : '';
  const device = context.device ? ` (${context.device})` : '';
  const lines: string[] = [`UI feedback${where}${device}:`, ''];

  items.forEach((item, i) => {
    const n = `${i + 1}.`;
    const pad = ' '.repeat(n.length + 1);
    const imageRef = (data: string | null): string => {
      if (!data) return '';
      images.push(data);
      return ` [image ${images.length}]`;
    };
    if (item.kind === 'element') {
      const el = item.element;
      const label = el.name ? ` "${el.name.slice(0, 60)}"` : '';
      const chain = el.components.length ? ` - ${el.components.slice(0, 3).join(' ← ')}` : '';
      lines.push(`${n} ${openingTag(el)}${label}${chain}`);
      if (el.source) {
        const loc = `${relativeSource(el.source.file, agentFolder)}:${el.source.line}`;
        lines.push(`${pad}${loc}`);
      }
      if (pages.length > 1) lines.push(`${pad}page: ${el.url}`);
      if (el.frameUrl) lines.push(`${pad}in iframe: ${el.frameUrl}`);
      lines.push(`${pad}selector: ${el.selector}`);
      lines.push(`${pad}${styleLine(el)}`);
      if (!el.source && el.html)
        lines.push(`${pad}html: ${el.html.replace(/\s+/g, ' ').slice(0, 600)}`);
      const comment = item.comment.trim() || '(no comment)';
      lines.push(`${pad}→ ${comment}${imageRef(item.image)}`);
    } else if (item.kind === 'screenshot') {
      lines.push(`${n} Screenshot of ${item.title || item.url}`);
      lines.push(`${pad}→ ${item.comment.trim() || '(no comment)'}${imageRef(item.image)}`);
    } else {
      lines.push(`${n} Console errors on ${item.url}:`);
      for (const l of item.lines.slice(0, 20)) {
        const src = l.source ? ` (${l.source}${l.line ? `:${l.line}` : ''})` : '';
        lines.push(
          `${pad}${l.level === 'error' ? 'error' : 'warning'}: ${l.message.slice(0, 400)}${src}`,
        );
      }
      if (item.comment.trim()) lines.push(`${pad}→ ${item.comment.trim()}`);
    }
    lines.push('');
  });
  return { text: lines.join('\n').trimEnd(), images };
}
