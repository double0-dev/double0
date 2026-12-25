// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatSnapshot, SNAPSHOT_FUNCTION, type SnapshotEntry } from './agent-snapshot';

type Result = { entries: SnapshotEntry[]; more: number; title: string; url: string };
const snapshot = (root: Element | null = null, cap = 400): Result =>
  ((0, eval)(`(${SNAPSHOT_FUNCTION})`) as (this: unknown, cap: number) => Result).call(root, cap);

describe('SNAPSHOT_FUNCTION', () => {
  const realRects = Element.prototype.getClientRects;
  beforeEach(() => {
    // jsdom has no layout: everything counts as laid out unless marked.
    Element.prototype.getClientRects = function () {
      return (this as Element).classList.contains('gone') ? ([] as never) : ([{}] as never);
    };
    document.title = 'Checkout';
    document.body.innerHTML = `
      <nav aria-label="Main"><a href="/cart?session=abc#top">Cart</a></nav>
      <main>
        <h2>Order summary</h2>
        <label for="email">Email</label><input id="email" value="emma@example.com">
        <input type="password" placeholder="Password" value="hunter2">
        <input type="checkbox" checked aria-label="Gift wrap">
        <button disabled>Pay now</button>
        <button class="gone">Hidden</button>
        <div aria-hidden="true"><button>Also hidden</button></div>
        <div role="button" tabindex="0">Custom</div>
        <section id="side"><button>Inside</button></section>
      </main>`;
  });
  afterEach(() => {
    Element.prototype.getClientRects = realRects;
  });

  it('lists what can be used, never what was typed', () => {
    const r = snapshot();
    expect(r.title).toBe('Checkout');
    expect(r.entries.map((e) => `${e.role}:${e.name}`)).toEqual([
      'navigation:Main',
      'link:Cart',
      'main:',
      'heading:Order summary',
      'textbox:Email',
      'textbox:Password',
      'checkbox:Gift wrap',
      'button:Pay now',
      'button:Custom',
      'button:Inside',
    ]);
    const text = JSON.stringify(r);
    expect(text).not.toContain('emma@example.com');
    expect(text).not.toContain('hunter2');
    expect(r.entries.find((e) => e.name === 'Email')?.filled).toBe(true);
    expect(r.entries.find((e) => e.name === 'Pay now')?.disabled).toBe(true);
    expect(r.entries.find((e) => e.name === 'Gift wrap')?.checked).toBe(true);
    expect((globalThis as { __d0Elements?: Element[] }).__d0Elements).toHaveLength(10);
  });

  it('lists inside one element, and counts what the cap leaves out', () => {
    expect(snapshot(document.getElementById('side')).entries.map((e) => e.name)).toEqual([
      'Inside',
    ]);
    const capped = snapshot(null, 3);
    expect(capped.entries).toHaveLength(3);
    expect(capped.more).toBe(7);
  });
});

describe('formatSnapshot', () => {
  it('prints refs, roles, names and states; links lose their query', () => {
    const text = formatSnapshot({
      title: 'Checkout',
      url: 'http://localhost:5173/checkout?token=abc',
      entries: [
        { role: 'heading', name: 'Order summary', level: 2 },
        { role: 'link', name: 'Cart', href: 'http://localhost:5173/cart?session=abc' },
        { role: 'textbox', name: 'Email', filled: true },
        { role: 'button', name: 'Pay now', disabled: true, offscreen: true },
      ],
      refs: ['e1', 'e2', 'e3', 'e4'],
      more: 12,
    });
    expect(text).toBe(
      [
        'Page: Checkout - http://localhost:5173/checkout',
        '[e1] heading2 "Order summary"',
        '[e2] link "Cart" (→ http://localhost:5173/cart)',
        '[e3] textbox "Email" (filled)',
        '[e4] button "Pay now" (disabled, offscreen)',
        '… 12 more not shown - snapshot --root <ref> to list inside one element',
      ].join('\n'),
    );
  });
});
