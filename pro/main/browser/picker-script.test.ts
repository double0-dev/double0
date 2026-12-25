// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ADOPT_ROOT_FUNCTION,
  CANCEL_PICK_SCRIPT,
  UNOPENED_HOSTS_SCRIPT,
  frameProbeListenScript,
  frameProbePostScript,
  frameProbeReadScript,
  markersScript,
  pickerScript,
} from './picker-script';
import { sanitizePick } from './element';

/** Run an injected script the way executeJavaScript does: as an expression. */
const run = (script: string): unknown => (0, eval)(script);

/**
 * jsdom 31 computes an unset `box-shadow` as `currentcolor none`, where
 * every browser reports `none` - and the picker reads a shadow as something an
 * overlay paints. Hand the script the browser's answer.
 */
const jsdomComputedStyle = window.getComputedStyle.bind(window);
const browserComputedStyle = (el: Element, pseudo?: string | null): CSSStyleDeclaration => {
  const cs = jsdomComputedStyle(el, pseudo);
  if (cs.boxShadow !== 'currentcolor none') return cs;
  return new Proxy(cs, {
    get: (target, key) => {
      if (key === 'boxShadow') return 'none';
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
};

describe('pickerScript', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <main class="content">
        <div class="summary">
          <button class="btn primary" data-testid="pay" aria-label="Pay now">Pay <b>now</b></button>
          <input type="password" value="hunter2" name="pw">
        </div>
      </main>`;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      setTimeout(() => cb(0), 0),
    );
    vi.stubGlobal('getComputedStyle', browserComputedStyle);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (window as { __d0Picker?: unknown }).__d0Picker;
  });

  /** The element and its ancestors - what the page paints at a point. */
  const ancestry = (el: Element): Element[] => {
    const out: Element[] = [];
    for (let e: Element | null = el; e; e = e.parentElement) out.push(e);
    return out;
  };
  /** The forced pass is the one made while the picker's pointer-events style is in. */
  const forcing = (): boolean =>
    Array.from(document.querySelectorAll('style')).some((s) =>
      s.textContent?.includes('pointer-events'),
    ) || (document.adoptedStyleSheets ?? []).length > 0;
  /**
   * Hover a point whose hit stack is `stack` (jsdom has no layout); `forced`
   * is what a hit test with every element's pointer events on finds there.
   * The picker hit-tests once per frame, so this waits for it.
   */
  const hoverStack = async (stack: Element[], forced: Element = stack[0]): Promise<void> => {
    document.elementsFromPoint = () => stack;
    document.elementFromPoint = () => (forcing() ? forced : stack[0]);
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 1, clientY: 1 }));
    await new Promise((r) => setTimeout(r, 0));
  };
  const hover = (el: Element): Promise<void> => hoverStack(ancestry(el));

  it('resolves with the clicked element and swallows the click', async () => {
    const pageClick = vi.fn();
    const button = document.querySelector('button')!;
    button.addEventListener('click', pageClick);
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    await hover(button.querySelector('b')!);
    // ↑ walks from the <b> to the button.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }));
    window.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    const raw = await picked;
    expect(pageClick).not.toHaveBeenCalled();
    expect(raw.tag).toBe('BUTTON');
    expect(raw.selector).toBe('button[data-testid="pay"]');
    expect(raw.name).toBe('Pay now');
    expect(raw.role).toBe('button');
    expect(raw.path).toEqual(['main.content', 'div.summary']);
    expect(raw.more).toBe(true);
    // The overlay is gone before main captures the screenshot.
    expect(document.querySelector('d0-picker')).toBeNull();
    expect(sanitizePick(raw)?.selector).toBe('button[data-testid="pay"]');
  });

  it('never copies a field value', async () => {
    const input = document.querySelector('input')!;
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    await hover(input);
    window.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const raw = await picked;
    expect(String(raw.html)).not.toContain('hunter2');
    expect(raw.text).toBe('');
    // The attribute map still has it - main's allowlist drops it (element.test.ts).
    expect(sanitizePick(raw)?.attributes.value).toBeUndefined();
  });

  it('resolves null on Esc and on cancel', async () => {
    const first = run(pickerScript()) as Promise<unknown>;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(await first).toBeNull();
    const second = run(pickerScript()) as Promise<unknown>;
    run(CANCEL_PICK_SCRIPT);
    expect(await second).toBeNull();
    expect(document.querySelector('d0-picker')).toBeNull();
  });

  it('reads the component chain and debug source off a React fiber', async () => {
    const button = document.querySelector('button')! as HTMLButtonElement & Record<string, unknown>;
    function CheckoutButton(): null {
      return null;
    }
    function Header(): null {
      return null;
    }
    button['__reactFiber$abc'] = {
      type: 'button',
      _debugSource: {
        fileName: '/Users/emmaw/acme/src/checkout-button.tsx',
        lineNumber: 42,
        columnNumber: 7,
      },
      return: {
        type: CheckoutButton,
        return: { type: 'div', return: { type: Header, return: null } },
      },
    };
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    await hover(button);
    window.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const raw = await picked;
    expect(raw.components).toEqual(['CheckoutButton', 'Header']);
    expect(raw.source).toEqual({
      file: '/Users/emmaw/acme/src/checkout-button.tsx',
      line: 42,
      column: 7,
    });
  });

  it('picks a disabled control on the release, which Chromium sends no click after', async () => {
    const button = document.querySelector('button')!;
    button.disabled = true;
    const pageRelease = vi.fn();
    button.addEventListener('pointerup', pageRelease);
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    await hover(button);
    window.dispatchEvent(
      new PointerEvent('pointerup', { bubbles: true, button: 0, shiftKey: true }),
    );
    const raw = await picked;
    expect(pageRelease).not.toHaveBeenCalled();
    expect(raw.tag).toBe('BUTTON');
    expect(raw.more).toBe(true);
  });

  it('picks once when the click follows the release', async () => {
    const button = document.querySelector('button')!;
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    await hover(button);
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }));
    // The click comes in the same dispatch and carries the modifier that counts.
    window.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    const raw = await picked;
    expect(raw.more).toBe(true);
  });

  it('picks a tap on its release and swallows the click that comes after', async () => {
    // A tap's click comes after a zero timeout - a disabled control gets none
    // at all - so the release picks, and the late click must not reach the
    // page (a tapped link navigated).
    const button = document.querySelector('button')!;
    const pageClick = vi.fn();
    button.addEventListener('click', pageClick);
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    await hover(button);
    window.dispatchEvent(
      new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'touch' }),
    );
    expect((await picked).tag).toBe('BUTTON');
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(pageClick).not.toHaveBeenCalled();
  });

  it("never lets a release pick's late swallowing eat the next pick's click", async () => {
    const button = document.querySelector('button')!;
    const first = run(pickerScript()) as Promise<Record<string, unknown>>;
    await hover(button);
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }));
    await first;
    const second = run(pickerScript()) as Promise<Record<string, unknown>>;
    await hover(document.querySelector('input')!);
    window.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect((await second).tag).toBe('INPUT');
  });

  it('picks what is under a click that comes before the frame reading the last move', async () => {
    const button = document.querySelector('button')!;
    const input = document.querySelector('input')!;
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    await hover(button);
    // Move and click in one frame: the hover has not read the move yet.
    document.elementsFromPoint = () => ancestry(input);
    document.elementFromPoint = () => input;
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 5, clientY: 5 }));
    window.dispatchEvent(
      new MouseEvent('click', { bubbles: true, clientX: 5, clientY: 5, detail: 1 }),
    );
    expect((await picked).tag).toBe('INPUT');
  });

  it('reaches a pointer-events: none element inside what the pointer hits', async () => {
    const button = document.querySelector('button')!;
    button.insertAdjacentHTML('afterbegin', '<svg class="icon" style="pointer-events:none"></svg>');
    const icon = button.querySelector('svg')!;
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    await hoverStack(ancestry(button), icon);
    // The forced pass leaves nothing behind.
    expect(forcing()).toBe(false);
    window.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const raw = await picked;
    expect(String(raw.tag).toLowerCase()).toBe('svg');
  });

  it('reaches an element whose inline pointer-events: none is !important', async () => {
    // No sheet outranks it: the pass flips it inline, and puts it back.
    const button = document.querySelector('button')!;
    button.insertAdjacentHTML(
      'afterbegin',
      '<span class="badge" style="pointer-events: none !important">3</span>',
    );
    const badge = button.querySelector('span')!;
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    document.elementsFromPoint = () => ancestry(button);
    document.elementFromPoint = () =>
      forcing() && badge.style.getPropertyValue('pointer-events') === 'auto' ? badge : button;
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 1, clientY: 1 }));
    await new Promise((r) => setTimeout(r, 0));
    expect(badge.style.getPropertyValue('pointer-events')).toBe('none');
    expect(badge.style.getPropertyPriority('pointer-events')).toBe('important');
    window.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect((await picked).attributes).toMatchObject({ class: 'badge' });
  });

  it('skips the forced pass over a hit with no element inside it', async () => {
    // A leaf cannot hold what it would find.
    const leaf = document.querySelector('b')!;
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    const forced = vi.fn(() => leaf);
    document.elementsFromPoint = () => ancestry(leaf);
    document.elementFromPoint = forced;
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 1, clientY: 1 }));
    await new Promise((r) => setTimeout(r, 0));
    expect(forced).not.toHaveBeenCalled();
    run(CANCEL_PICK_SCRIPT);
    await picked;
  });

  it('keeps the hit when the forced pass lands outside it (a toast layer over the page)', async () => {
    const button = document.querySelector('button')!;
    document.body.insertAdjacentHTML(
      'beforeend',
      '<div class="toasts" style="pointer-events:none;position:fixed;inset:0"></div>',
    );
    const toasts = document.querySelector('.toasts')!;
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    await hoverStack(ancestry(button), toasts);
    window.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect((await picked).tag).toBe('BUTTON');
  });

  it('looks through an empty transparent overlay, not through a painted one', async () => {
    const button = document.querySelector('button')!;
    document.body.insertAdjacentHTML(
      'beforeend',
      '<div class="cover" style="position:fixed;inset:0"></div><div class="scrim" style="position:fixed;inset:0;background:rgba(0,0,0,.4)"></div>',
    );
    const cover = document.querySelector('.cover')!;
    const scrim = document.querySelector('.scrim')!;
    const first = run(pickerScript()) as Promise<Record<string, unknown>>;
    await hoverStack([cover, ...ancestry(button)]);
    window.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect((await first).tag).toBe('BUTTON');
    const second = run(pickerScript()) as Promise<Record<string, unknown>>;
    await hoverStack([scrim, ...ancestry(button)]);
    window.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect((await second).attributes).toMatchObject({ class: 'scrim' });
  });

  it('never skips a transparent box that holds something (children, a component)', async () => {
    const button = document.querySelector('button')!;
    document.body.insertAdjacentHTML(
      'beforeend',
      '<nav class="header" style="position:fixed;inset:0"><a href="#">Home</a></nav><acme-fab class="fab" style="position:fixed;inset:0"></acme-fab>',
    );
    for (const sel of ['.header', '.fab']) {
      const box = document.querySelector(sel)!;
      const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
      await hoverStack([box, ...ancestry(button)]);
      window.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect((await picked).attributes).toMatchObject({ class: sel.slice(1) });
    }
  });

  it('numbers siblings right under a shadow root', async () => {
    document.body.insertAdjacentHTML('beforeend', '<acme-bar id="bar"></acme-bar>');
    const bar = document.getElementById('bar')!;
    const shadow = bar.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<button>One</button><button>Two</button>';
    const two = shadow.querySelectorAll('button')[1];
    (shadow as ShadowRoot & { elementFromPoint: () => Element }).elementFromPoint = () => two;
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    await hover(bar);
    window.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const raw = await picked;
    expect(raw.selector).toBe('#bar >>> button:nth-of-type(2)');
    // The marker finds the same button, not the first one.
    const rect = vi.spyOn(two, 'getBoundingClientRect');
    run(markersScript([{ n: 1, selector: String(raw.selector) }]));
    expect(rect).toHaveBeenCalled();
    run(markersScript([]));
  });

  it('walks into an open shadow root and names the host in the selector', async () => {
    document.body.insertAdjacentHTML('beforeend', '<acme-card id="card"></acme-card>');
    const card = document.getElementById('card')!;
    const shadow = card.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<div class="body"><button class="buy">Buy</button></div>';
    const buy = shadow.querySelector('button')!;
    (shadow as ShadowRoot & { elementFromPoint: () => Element }).elementFromPoint = () => buy;
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    await hover(card);
    window.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const raw = await picked;
    expect(raw.tag).toBe('BUTTON');
    expect(raw.selector).toBe('#card >>> button.buy');
    expect(raw.path).toEqual(['acme-card', 'div.body']);

    // ↑ steps out of the root onto its host.
    const again = run(pickerScript()) as Promise<Record<string, unknown>>;
    await hover(card);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }));
    window.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect((await again).selector).toBe('#card');
  });
});

describe('pickerScript in a page with closed roots and frames', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete (window as { __d0Picker?: unknown }).__d0Picker;
  });
  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      setTimeout(() => cb(0), 0),
    );
  });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  type Picker = { addRoot: (h: Element, r: unknown) => void };

  it('walks into a closed root once main hands it over, and names it in the selector', async () => {
    document.body.innerHTML = '<acme-pay id="pay"></acme-pay><acme-pay id="other"></acme-pay>';
    const pay = document.getElementById('pay')!;
    const shadow = pay.attachShadow({ mode: 'closed' });
    shadow.innerHTML = '<button class="buy">Buy</button>';
    const buy = shadow.querySelector('button')!;
    (shadow as ShadowRoot & { elementFromPoint: () => Element }).elementFromPoint = () => buy;
    document.elementsFromPoint = () => [pay, document.body, document.documentElement];
    document.elementFromPoint = () => pay;
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 1, clientY: 1 }));
    await tick();
    const picker = (window as unknown as { __d0Picker: Picker }).__d0Picker;
    // A root claimed for another host is refused.
    picker.addRoot(document.getElementById('other')!, shadow);
    await tick();
    picker.addRoot(pay, shadow);
    // The hover re-reads where the pointer is.
    await tick();
    window.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const raw = await picked;
    expect(raw.tag).toBe('BUTTON');
    expect(raw.selector).toBe('#pay >>> button.buy');

    const rect = vi.spyOn(buy, 'getBoundingClientRect');
    run(markersScript([{ n: 1, selector: '#pay >>> button.buy' }]));
    expect(rect).not.toHaveBeenCalled();
    (window as unknown as { __d0Markers: Picker }).__d0Markers.addRoot(pay, shadow);
    await vi.waitFor(() => expect(rect).toHaveBeenCalled());
    run(markersScript([]));
  });

  it('outlines a frame the pointer went into and hands it the arrow keys', async () => {
    document.body.innerHTML = '<iframe id="story"></iframe><p>text</p>';
    const story = document.getElementById('story') as HTMLIFrameElement;
    const post = vi.spyOn(story.contentWindow!, 'postMessage');
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    story.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    const pageKey = vi.fn();
    window.addEventListener('keydown', pageKey);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }));
    expect(post).toHaveBeenCalledWith({ __d0PickerKey: 'ArrowUp', repeat: false }, '*');
    expect(pageKey).not.toHaveBeenCalled();
    window.removeEventListener('keydown', pageKey);
    run(CANCEL_PICK_SCRIPT);
    expect(await picked).toBeNull();
  });

  it('marks the frame a child picker says the pointer went into, and calls it off on the way out', async () => {
    // A cross-site frame gives its parent no mouse event at all: the frame's
    // picker says so, and the parent hands it the keys from then on.
    document.body.innerHTML = '<iframe id="story"></iframe><p>text</p>';
    const story = document.getElementById('story') as HTMLIFrameElement;
    const p = document.querySelector('p')!;
    const post = vi.spyOn(story.contentWindow!, 'postMessage');
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    window.dispatchEvent(
      new MessageEvent('message', { data: { __d0PickerIn: true }, source: story.contentWindow }),
    );
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    expect(post).toHaveBeenCalledWith({ __d0PickerKey: 'ArrowDown', repeat: false }, '*');
    // Back on the page: the frame drops its outline.
    document.elementsFromPoint = () => [p, document.body, document.documentElement];
    document.elementFromPoint = () => p;
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 1, clientY: 1 }));
    expect(post).toHaveBeenCalledWith({ __d0PickerOut: true }, '*');
    await tick();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }));
    expect(post).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect((await picked).tag).toBe('BODY');
  });

  it('finds the frame a child picker speaks for inside an open shadow root', async () => {
    // jsdom gives a frame in a shadow root no window: it borrows one from a
    // frame that is then removed, so only the walk into the root finds it.
    document.body.innerHTML = '<acme-embed></acme-embed><iframe id="donor"></iframe>';
    const root = document.querySelector('acme-embed')!.attachShadow({ mode: 'open' });
    root.innerHTML = '<iframe></iframe>';
    const f = root.querySelector('iframe')!;
    const donor = document.getElementById('donor') as HTMLIFrameElement;
    Object.defineProperty(f, 'contentWindow', { value: donor.contentWindow });
    donor.remove();
    const post = vi.spyOn(f.contentWindow!, 'postMessage');
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    window.dispatchEvent(
      new MessageEvent('message', { data: { __d0PickerIn: true }, source: f.contentWindow }),
    );
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }));
    expect(post).toHaveBeenCalledWith({ __d0PickerKey: 'ArrowUp', repeat: false }, '*');
    run(CANCEL_PICK_SCRIPT);
    await picked;
  });

  it('as a frame: tells its parent the pointer came in, and takes keys and leave notes from it', async () => {
    const parent = { postMessage: vi.fn() };
    const fromParent = parent as unknown as Window;
    vi.spyOn(window, 'parent', 'get').mockReturnValue(fromParent);
    document.body.innerHTML = '<main><p class="a">a</p></main>';
    const p = document.querySelector('p')!;
    document.elementsFromPoint = () => [p, document.querySelector('main')!, document.body];
    document.elementFromPoint = () => p;
    const move = () =>
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 1, clientY: 1 }));

    const first = run(pickerScript()) as Promise<Record<string, unknown>>;
    move();
    move();
    // Once per arrival, not per move.
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    expect(parent.postMessage).toHaveBeenCalledWith({ __d0PickerIn: true }, '*');
    await tick();
    // A step from the parent counts; the same from anyone else does not
    // (two steps would reach the body).
    const key = (source: Window) =>
      window.dispatchEvent(
        new MessageEvent('message', { data: { __d0PickerKey: 'ArrowUp' }, source }),
      );
    key(window);
    key(fromParent);
    window.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect((await first).tag).toBe('MAIN');

    // Left (the parent says so), then back: the parent hears of the arrival again.
    parent.postMessage.mockClear();
    const second = run(pickerScript()) as Promise<Record<string, unknown>>;
    move();
    window.dispatchEvent(
      new MessageEvent('message', { data: { __d0PickerOut: true }, source: fromParent }),
    );
    move();
    expect(parent.postMessage).toHaveBeenCalledTimes(2);
    run(CANCEL_PICK_SCRIPT);
    expect(await second).toBeNull();
  });

  it('ignores a key message that does not come from its parent frame', async () => {
    // The top page has no parent: anything posted to it is the page's own.
    document.body.innerHTML = '<p class="a">a</p>';
    const p = document.querySelector('p')!;
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    document.elementsFromPoint = () => [p, document.body, document.documentElement];
    document.elementFromPoint = () => p;
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 1, clientY: 1 }));
    await tick();
    window.dispatchEvent(
      new MessageEvent('message', { data: { __d0PickerKey: 'ArrowUp' }, source: window }),
    );
    window.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect((await picked).tag).toBe('P');
  });
});

describe('frame probe', () => {
  it('answers with the content box of the frame whose window posted the token', async () => {
    document.body.innerHTML = '<iframe id="a"></iframe><iframe id="b"></iframe>';
    const b = document.getElementById('b') as HTMLIFrameElement;
    b.getBoundingClientRect = () => ({ left: 40, top: 60 }) as DOMRect;
    run(frameProbeListenScript('t1'));
    // Someone else's message, then a wrong token: both ignored.
    window.dispatchEvent(new MessageEvent('message', { data: 'hello', source: b.contentWindow }));
    window.dispatchEvent(
      new MessageEvent('message', { data: { __d0FrameProbe: 't0' }, source: b.contentWindow }),
    );
    window.dispatchEvent(
      new MessageEvent('message', { data: { __d0FrameProbe: 't1' }, source: b.contentWindow }),
    );
    expect(await run(frameProbeReadScript('t1'))).toEqual({ x: 40, y: 60, sx: 1, sy: 1 });
    // Read once: the promise is dropped.
    expect(await run(frameProbeReadScript('t1'))).toBeNull();
  });

  it('reports the scale of a transformed frame and starts its content past the scaled border', async () => {
    // transform: scale(.5) on a 400x300 frame with a 4px border: drawn 200x150.
    document.body.innerHTML = '<iframe id="z" style="border: 4px solid; padding: 0"></iframe>';
    const z = document.getElementById('z') as HTMLIFrameElement;
    z.getBoundingClientRect = () => ({ left: 10, top: 20, width: 200, height: 150 }) as DOMRect;
    Object.defineProperty(z, 'offsetWidth', { value: 400 });
    Object.defineProperty(z, 'offsetHeight', { value: 300 });
    Object.defineProperty(z, 'clientLeft', { value: 4 });
    Object.defineProperty(z, 'clientTop', { value: 4 });
    run(frameProbeListenScript('t3'));
    window.dispatchEvent(
      new MessageEvent('message', { data: { __d0FrameProbe: 't3' }, source: z.contentWindow }),
    );
    expect(await run(frameProbeReadScript('t3'))).toEqual({ x: 12, y: 22, sx: 0.5, sy: 0.5 });
  });

  it('never matches a message without a sender to a frame without a window', async () => {
    // A frame in a shadow root has no window in jsdom (nor a frame being torn
    // down): null === null must not place anything.
    document.body.innerHTML = '<acme-embed></acme-embed><iframe id="real"></iframe>';
    const root = document.querySelector('acme-embed')!.attachShadow({ mode: 'open' });
    root.innerHTML = '<iframe></iframe>';
    root.querySelector('iframe')!.getBoundingClientRect = () => ({ left: 1, top: 1 }) as DOMRect;
    const real = document.getElementById('real') as HTMLIFrameElement;
    real.getBoundingClientRect = () => ({ left: 70, top: 80 }) as DOMRect;
    run(frameProbeListenScript('t5'));
    window.dispatchEvent(new MessageEvent('message', { data: { __d0FrameProbe: 't5' } }));
    window.dispatchEvent(
      new MessageEvent('message', { data: { __d0FrameProbe: 't5' }, source: real.contentWindow }),
    );
    expect(await run(frameProbeReadScript('t5'))).toMatchObject({ x: 70, y: 80 });
  });

  it('finds a frame inside an open shadow root', async () => {
    // jsdom gives a frame in a shadow root no window: it borrows one from a
    // frame after it (the walk reaches the shadow root first).
    document.body.innerHTML = '<acme-embed></acme-embed><iframe id="donor"></iframe>';
    const root = document.querySelector('acme-embed')!.attachShadow({ mode: 'open' });
    root.innerHTML = '<iframe></iframe>';
    const f = root.querySelector('iframe')!;
    const donor = document.getElementById('donor') as HTMLIFrameElement;
    Object.defineProperty(f, 'contentWindow', { value: donor.contentWindow });
    f.getBoundingClientRect = () => ({ left: 5, top: 6 }) as DOMRect;
    run(frameProbeListenScript('t4'));
    window.dispatchEvent(
      new MessageEvent('message', { data: { __d0FrameProbe: 't4' }, source: f.contentWindow }),
    );
    expect(await run(frameProbeReadScript('t4'))).toMatchObject({ x: 5, y: 6 });
  });

  it('posts the token to the parent', () => {
    const post = vi.spyOn(window.parent, 'postMessage');
    run(frameProbePostScript('t2'));
    expect(post).toHaveBeenCalledWith({ __d0FrameProbe: 't2' }, '*');
  });
});

describe('pickerScript addRoot', () => {
  it('refuses a root handed over for another host', async () => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      setTimeout(() => cb(0), 0),
    );
    document.body.innerHTML = '<acme-pay id="pay"></acme-pay><acme-pay id="other"></acme-pay>';
    const shadow = document.getElementById('pay')!.attachShadow({ mode: 'closed' });
    shadow.innerHTML = '<button>Buy</button>';
    const other = document.getElementById('other')!;
    (shadow as ShadowRoot & { elementFromPoint: () => Element }).elementFromPoint = () =>
      shadow.querySelector('button')!;
    document.elementsFromPoint = () => [other, document.body, document.documentElement];
    document.elementFromPoint = () => other;
    const picked = run(pickerScript()) as Promise<Record<string, unknown>>;
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 1, clientY: 1 }));
    await new Promise((r) => setTimeout(r, 0));
    (
      window as unknown as { __d0Picker: { addRoot: (h: Element, r: unknown) => void } }
    ).__d0Picker.addRoot(other, shadow);
    await new Promise((r) => setTimeout(r, 0));
    window.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect((await picked).attributes).toMatchObject({ id: 'other' });
    vi.unstubAllGlobals();
  });
});

describe('ADOPT_ROOT_FUNCTION', () => {
  it("hands a page's closed root over, never the picker's own overlay root", () => {
    const adopt = (0, eval)(`(${ADOPT_ROOT_FUNCTION})`) as (this: ShadowRoot) => unknown;
    const addRoot = vi.fn();
    (window as unknown as { __d0Picker: unknown }).__d0Picker = { addRoot };
    document.body.innerHTML = '<acme-pay></acme-pay><d0-picker></d0-picker>';
    const page = document.querySelector('acme-pay')!.attachShadow({ mode: 'closed' });
    const ours = document.querySelector('d0-picker')!.attachShadow({ mode: 'closed' });
    expect(adopt.call(page)).toBe(true);
    expect(adopt.call(ours)).toBe(false);
    expect(addRoot).toHaveBeenCalledTimes(1);
    expect(addRoot).toHaveBeenCalledWith(page.host, page);
    delete (window as { __d0Picker?: unknown }).__d0Picker;
  });
});

describe('UNOPENED_HOSTS_SCRIPT', () => {
  it('says yes only for a custom element whose root the page cannot see', () => {
    document.body.innerHTML = '<acme-open id="o"></acme-open><div></div>';
    document.getElementById('o')!.attachShadow({ mode: 'open' }).innerHTML = '<span></span>';
    expect(run(UNOPENED_HOSTS_SCRIPT)).toBe(false);
    document.getElementById('o')!.shadowRoot!.innerHTML = '<acme-closed></acme-closed>';
    expect(run(UNOPENED_HOSTS_SCRIPT)).toBe(true);
  });
});

describe('markersScript', () => {
  it('draws one marker per matching selector and removes them on an empty list', () => {
    document.body.innerHTML = '<p id="a">a</p>';
    run(
      markersScript([
        { n: 1, selector: '#a' },
        { n: 2, selector: '#missing' },
      ]),
    );
    expect(document.querySelector('d0-markers')).not.toBeNull();
    run(markersScript([]));
    expect(document.querySelector('d0-markers')).toBeNull();
  });

  it('resolves a selector through open shadow roots', () => {
    document.body.innerHTML = '<acme-card id="card"></acme-card>';
    const shadow = document.getElementById('card')!.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<button class="buy">Buy</button>';
    const rect = vi.spyOn(shadow.querySelector('button')!, 'getBoundingClientRect');
    run(markersScript([{ n: 1, selector: '#card >>> button.buy' }]));
    expect(rect).toHaveBeenCalled();
    run(markersScript([]));
  });

  it('cannot be broken out of by a selector', () => {
    // The list is JSON - a quote or backtick in a selector stays data.
    expect(() => run(markersScript([{ n: 1, selector: '"]); throw 1; //`' }]))).not.toThrow();
    run(markersScript([]));
  });
});
