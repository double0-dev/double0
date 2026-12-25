/**
 * A review comment's body made ready for the Markdown renderer.
 * People write Markdown; bots (code
 * scanners, CI reporters) write HTML - `<b>`, `<code>`, `<pre>`, badge
 * `<img>`s, `<details>` - which the renderer shows as text. The common tags
 * become their Markdown, every other tag is dropped (never rendered as HTML),
 * and code - fenced blocks and inline spans - is left exactly as written.
 */

const ENTITIES: Record<string, string> = {
  '&lt;': '<',
  '&gt;': '>',
  '&amp;': '&',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
};

function decode(text: string): string {
  return text.replace(/&(?:lt|gt|amp|quot|#39|apos|nbsp);/g, (e) => ENTITIES[e] ?? e);
}

const attr = (tag: string, name: string): string | null => {
  const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(tag);
  return m ? (m[2] ?? m[3] ?? null) : null;
};

/** HTML outside code converted; code untouched. */
function convertProse(text: string): string {
  // Inline code spans are kept as they are.
  return text
    .split(/(`[^`\n]+`)/)
    .map((part, i) => (i % 2 === 1 ? part : convertHtml(part)))
    .join('');
}

function convertHtml(s: string): string {
  if (!/<\/?[a-z][^>]*>/i.test(s)) return s;
  let out = s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<img\b[^>]*>/gi, (tag) => {
      const alt = attr(tag, 'alt');
      return alt ? `[${alt}]` : '';
    })
    .replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, (whole, label: string) => {
      const href = attr(whole, 'href');
      const text = label.replace(/<[^>]+>/g, '').trim();
      return href && /^https?:\/\//i.test(href) ? `[${text || href}](${href})` : text;
    })
    .replace(
      /<code>([\s\S]*?)<\/code>/gi,
      (_w, code: string) => `\`${decode(code.replace(/<[^>]+>/g, ''))}\``,
    )
    .replace(/<(b|strong)>([\s\S]*?)<\/\1>/gi, (_w, _t, inner: string) => `**${inner}**`)
    .replace(/<(i|em)>([\s\S]*?)<\/\1>/gi, (_w, _t, inner: string) => `*${inner}*`)
    .replace(/<summary>([\s\S]*?)<\/summary>/gi, (_w, inner: string) => `\n**${inner.trim()}**\n`)
    .replace(/<\/?(p|div|pre|details|blockquote|ul|ol|table|tr|h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/?[a-z][^>]*>/gi, '');
  // An empty <b></b> leaves `****`, which reads as a rule: drop it.
  out = out.replace(/(?<!\*)\*{4}(?!\*)/g, '');
  return decode(out).replace(/\n{3,}/g, '\n\n');
}

export function commentMarkdown(body: string): string {
  // Fenced blocks are code: never touched.
  return body
    .split(/(^```[\s\S]*?^```[^\n]*$)/m)
    .map((part, i) => (i % 2 === 1 ? part : convertProse(part)))
    .join('')
    .trim();
}
