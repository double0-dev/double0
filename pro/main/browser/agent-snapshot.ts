/**
 * `d0 browser snapshot`: the
 * page's interactive elements, headings and landmarks as lines with refs
 * (`[e12] button "Add to cart"`), not the full accessibility tree - that is
 * 36 000 nodes / 17 MB on a large page (spike 2).
 *
 * SNAPSHOT_FUNCTION runs in an isolated world (the page cannot replace the
 * functions it calls) with `this` = the root element; it stores the
 * elements it lists on `globalThis.__d0Elements` for the caller to turn into
 * node ids, and returns their descriptions. Field VALUES never leave the
 * page - a textbox reports only whether it is filled. formatSnapshot is pure.
 */
import { redactSecrets, stripUrl } from './element';

export type SnapshotEntry = {
  role: string;
  name: string;
  /** Heading level. */
  level?: number;
  /** A link's target, query and hash removed. */
  href?: string;
  disabled?: boolean;
  checked?: boolean;
  expanded?: boolean;
  /** Textboxes: whether something is typed in (never what). */
  filled?: boolean;
  /** Outside the viewport (scrolled away). */
  offscreen?: boolean;
};

/** Lines a snapshot prints before saying how many it left out. */
export const SNAPSHOT_CAP = 400;

export const SNAPSHOT_FUNCTION = `function (cap) {
  const root = this && this.nodeType === 1 ? this : document.body || document.documentElement;
  const SEL = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[contenteditable=""],[contenteditable=true],[tabindex]:not([tabindex="-1"]),h1,h2,h3,h4,h5,h6,[role],main,nav,header,footer,aside,form,dialog';
  const LANDMARK = { MAIN: 'main', NAV: 'navigation', HEADER: 'banner', FOOTER: 'contentinfo', ASIDE: 'complementary', FORM: 'form', DIALOG: 'dialog' };
  const ROLES = new Set(['button','link','checkbox','radio','tab','menuitem','menuitemcheckbox','menuitemradio','switch','option','combobox','textbox','searchbox','slider','spinbutton','listbox','heading','dialog','alertdialog','navigation','main','banner','contentinfo','complementary','form','search','tabpanel','alert','status']);
  const text = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const clip = (s) => (s.length > 100 ? s.slice(0, 99) + '…' : s);
  const visible = (el) => {
    if (el.closest('[aria-hidden="true"],[hidden],[inert]')) return false;
    if (!el.getClientRects().length) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0';
  };
  const inputRole = (el) => {
    const t = (el.getAttribute('type') || 'text').toLowerCase();
    if (t === 'checkbox') return 'checkbox';
    if (t === 'radio') return 'radio';
    if (t === 'range') return 'slider';
    if (t === 'number') return 'spinbutton';
    if (t === 'search') return 'searchbox';
    if (['button','submit','reset','image'].includes(t)) return 'button';
    if (['file','color','date','datetime-local','month','time','week'].includes(t)) return 'button';
    return 'textbox';
  };
  const roleOf = (el) => {
    const r = (el.getAttribute('role') || '').split(' ')[0].toLowerCase();
    if (r) return ROLES.has(r) ? r : null;
    const tag = el.tagName;
    if (tag === 'A') return 'link';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'INPUT') return inputRole(el);
    if (tag === 'SELECT') return el.multiple ? 'listbox' : 'combobox';
    if (tag === 'TEXTAREA' || el.isContentEditable) return 'textbox';
    if (/^H[1-6]$/.test(tag)) return 'heading';
    if (LANDMARK[tag]) return tag === 'FORM' && !el.getAttribute('aria-label') ? null : LANDMARK[tag];
    if (el.hasAttribute('tabindex')) return 'button';
    return null;
  };
  const nameOf = (el, role) => {
    const aria = el.getAttribute('aria-label');
    if (aria) return text(aria);
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\\s+/).map((id) => document.getElementById(id)).filter(Boolean).map((n) => n.textContent).join(' ');
      if (text(t)) return text(t);
    }
    if (el.labels && el.labels.length) return text([...el.labels].map((l) => l.textContent).join(' '));
    if (el.tagName === 'INPUT') {
      const t = (el.getAttribute('type') || '').toLowerCase();
      if (['button','submit','reset'].includes(t)) return text(el.getAttribute('value') || t);
      return text(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '');
    }
    if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return text(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '');
    if (['navigation','main','banner','contentinfo','complementary','form','dialog','search'].includes(role)) return '';
    const own = text(el.innerText || el.textContent);
    if (own) return own;
    const img = el.querySelector('img[alt],svg[aria-label]');
    if (img) return text(img.getAttribute('alt') || img.getAttribute('aria-label'));
    return text(el.getAttribute('title') || '');
  };
  const out = [];
  const els = [];
  const vh = innerHeight, vw = innerWidth;
  const all = [root, ...root.querySelectorAll(SEL)];
  let more = 0;
  for (const el of all) {
    if (el === root && !el.matches(SEL)) continue;
    const role = roleOf(el);
    if (!role || !visible(el)) continue;
    if (out.length >= cap) { more++; continue; }
    const e = { role, name: clip(nameOf(el, role)) };
    if (role === 'heading') e.level = Number((el.tagName.match(/^H([1-6])$/) || [])[1] || el.getAttribute('aria-level') || 2);
    if (role === 'link' && el.getAttribute('href')) e.href = el.href;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') e.disabled = true;
    if (role === 'checkbox' || role === 'radio' || role === 'switch') e.checked = el.checked === true || el.getAttribute('aria-checked') === 'true';
    if (el.hasAttribute('aria-expanded')) e.expanded = el.getAttribute('aria-expanded') === 'true';
    if (role === 'textbox' || role === 'searchbox' || role === 'spinbutton') e.filled = el.isContentEditable ? !!text(el.textContent) : !!el.value;
    const r = el.getBoundingClientRect();
    if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) e.offscreen = true;
    out.push(e);
    els.push(el);
  }
  globalThis.__d0Elements = els;
  return { entries: out, more, title: document.title, url: location.href };
}`;

/** The lines the agent reads; `refs[i]` is the ref of `entries[i]`. */
export function formatSnapshot(input: {
  title: string;
  url: string;
  entries: SnapshotEntry[];
  refs: string[];
  more: number;
}): string {
  const lines = [
    `Page: ${redactSecrets(input.title || '(untitled)')} - ${stripUrl(input.url) || input.url}`,
  ];
  input.entries.forEach((e, i) => {
    const bits = [`[${input.refs[i]}]`, e.role === 'heading' ? `heading${e.level ?? ''}` : e.role];
    if (e.name) bits.push(JSON.stringify(redactSecrets(e.name)));
    const state: string[] = [];
    if (e.href) state.push(`→ ${stripUrl(e.href) || e.href}`);
    if (e.disabled) state.push('disabled');
    if (e.checked !== undefined) state.push(e.checked ? 'checked' : 'unchecked');
    if (e.expanded !== undefined) state.push(e.expanded ? 'expanded' : 'collapsed');
    if (e.filled !== undefined) state.push(e.filled ? 'filled' : 'empty');
    if (e.offscreen) state.push('offscreen');
    if (state.length) bits.push(`(${state.join(', ')})`);
    lines.push(bits.join(' '));
  });
  if (input.entries.length === 0) lines.push('(nothing interactive is visible)');
  if (input.more > 0)
    lines.push(`… ${input.more} more not shown - snapshot --root <ref> to list inside one element`);
  return lines.join('\n');
}
