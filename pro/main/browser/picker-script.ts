/**
 * Scripts main injects into a browser tab's page with `executeJavaScript`.
 * They run in the page's own
 * world - that is the only place React's fiber tree and the DOM are
 * reachable - so they are plain ES2020, self-contained strings.
 *
 * `pickerScript` draws a hover outline and a label chip in a closed shadow
 * root and resolves with the clicked element's raw payload (or null on Esc /
 * cancel). The page can see and tamper with it; main sanitises the result
 * (element.ts › sanitizePick). `markersScript` paints the numbered discs of
 * the elements already in the review.
 *
 * What a pick must reach (each one was unpickable once, 2026-11-12):
 * - a disabled form control and anything inside it - Chromium sends it no
 *   `click`, so a release with no click after it picks too; a tap's click
 *   comes AFTER that pick (past a zero timeout), so the page's mouse events
 *   stay swallowed for a moment after a pick made on a release;
 * - a `pointer-events: none` element (an icon inside a button, a badge) -
 *   hit testing skips it, so the hover also tests with pointer events forced
 *   on and takes that hit when it lies inside the normal one; the forcing
 *   sheet is an adopted constructable one (a strict CSP blocks a `<style>`
 *   and reported a violation per frame) and goes into each open shadow root
 *   the hover walks; an inline `pointer-events: none !important` outranks
 *   any sheet, so those few elements are flipped inline for the pass. The
 *   pass runs only over a hit with element children (nothing else can hold
 *   the element it finds); it costs ~0.03 ms on a 20 000-element page;
 * - an element under a transparent hit-catcher (an empty overlay or link
 *   cover) - the catcher is skipped when what lies under it is not its own
 *   ancestor. A catcher has nothing to show at all: no children, no shadow
 *   root, not a custom element, no ::before / ::after, no filter - an icon
 *   font's `<i>`, a floating web component or a header's gap were skipped
 *   once;
 * - an element inside a shadow root - the hover walks into it, and its
 *   selector names each shadow host, joined by ` >>> ` (markersScript
 *   resolves the same form). A CLOSED root is out of the page's reach: main
 *   reads it through the debugger and hands it over (`addRoot`,
 *   pick-frames.ts › adoptClosedRoots);
 * - an element inside an iframe - main runs the picker in every frame and
 *   the frame clicked in answers (pick-frames.ts). The pointer going into a
 *   frame stops the parent's moves, and a cross-site frame (its own
 *   process) gives the parent no event at all: the frame's picker posts
 *   `__d0PickerIn` up the chain, and each parent outlines the frame element
 *   without a label and hands ↑ / ↓ / Alt down to it by `postMessage` (the
 *   keyboard stays in the focused frame). A frame the pointer leaves drops
 *   its outline: its parent posts `__d0PickerOut` down the chain once the
 *   pointer moves there (a frame nested in another process gets no
 *   mouseout of its own).
 *
 * No line may start with `import` inside these strings (electron-vite's ESM
 * shim, see CLAUDE.md › Dev workflow gotchas).
 */

const PICKER = String.raw`(() => {
  const W = window;
  if (W.__d0Picker) W.__d0Picker.cancel();
  return new Promise((resolve) => {
    const doc = document;
    const host = doc.createElement('d0-picker');
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML =
      '<style>' +
      '.box{position:fixed;box-sizing:border-box;border:2px solid #a8c945;background:rgba(168,201,69,.12);border-radius:2px;display:none}' +
      '.label{position:fixed;display:none;gap:6px;align-items:center;padding:3px 7px;border-radius:4px;background:#a8c945;color:#141414;font:600 11px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;max-width:90vw;overflow:hidden}' +
      '.label i{font:500 11px/1.35 system-ui,sans-serif;font-style:normal;opacity:.8}' +
      '.label s{text-decoration:none;font-weight:400;font-size:10px;opacity:.7}' +
      '</style><div class="box"></div><div class="label"><b></b><i></i><s></s></div>';
    const box = root.querySelector('.box');
    // Hit testing with every page element's pointer events forced on, while
    // the hover reads it; the overlays of ours stay transparent to it.
    const FORCE_CSS = '*:not(d0-picker):not(d0-markers){pointer-events:auto!important}';
    let forceSheet = null;
    try {
      if ('adoptedStyleSheets' in doc) { forceSheet = new CSSStyleSheet(); forceSheet.replaceSync(FORCE_CSS); }
    } catch (e) { forceSheet = null; }
    const force = doc.createElement('style');
    force.textContent = FORCE_CSS;
    const label = root.querySelector('.label');
    const cursor = doc.createElement('style');
    cursor.textContent = '*{cursor:crosshair!important}';
    doc.documentElement.appendChild(host);
    (doc.head || doc.documentElement).appendChild(cursor);

    let base = null;
    let current = null;
    // The frame element the pointer went into (its own picker hovers there).
    let inFrame = null;
    // Closed shadow roots main handed over, by host.
    const closedRoots = new WeakMap();
    const rootOf = (e) => e.shadowRoot || closedRoots.get(e) || null;

    const reactFiber = (el) => {
      for (const k in el) {
        if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) return el[k];
      }
      return null;
    };
    const typeName = (t) => {
      if (!t) return null;
      if (typeof t === 'function') return t.displayName || t.name || null;
      if (typeof t === 'object') {
        if (t.displayName) return t.displayName;
        if (t.render) return t.render.displayName || t.render.name || null;
        if (t.type) return typeName(t.type);
      }
      return null;
    };
    const SKIP = /^(Fragment|Suspense|StrictMode|Profiler|Provider|Consumer|Context|ForwardRef|Memo|Anonymous|_c\d*)$/;
    const frameworkInfo = (el) => {
      const out = { components: [], source: null, stack: null };
      const fiber = reactFiber(el);
      if (fiber) {
        const ds = fiber._debugSource;
        if (ds && ds.fileName) out.source = { file: ds.fileName, line: ds.lineNumber, column: ds.columnNumber };
        else if (fiber._debugStack && fiber._debugStack.stack) out.stack = String(fiber._debugStack.stack).slice(0, 8000);
        let f = fiber.return;
        let guard = 0;
        while (f && out.components.length < 6 && guard++ < 200) {
          if (typeof f.type !== 'string') {
            const n = typeName(f.type);
            if (n && !SKIP.test(n) && out.components[out.components.length - 1] !== n) out.components.push(n);
          }
          f = f.return;
        }
        return out;
      }
      let vue = el.__vueParentComponent;
      while (vue && out.components.length < 6) {
        const n = vue.type && (vue.type.name || vue.type.__name);
        if (n) out.components.push(n);
        if (!out.source && vue.type && vue.type.__file) out.source = { file: vue.type.__file, line: 1 };
        vue = vue.parent;
      }
      const sv = el.__svelte_meta;
      if (!out.source && sv && sv.loc && sv.loc.file) {
        out.source = { file: sv.loc.file, line: (sv.loc.line || 0) + 1, column: (sv.loc.column || 0) + 1 };
      }
      return out;
    };

    // An element's parent across shadow boundaries (an open root's host).
    const up = (e) => e.parentElement || (e.parentNode && e.parentNode.host) || null;
    const within = (anc, e) => {
      for (let x = e; x; x = up(x)) if (x === anc) return true;
      return false;
    };
    // An empty, transparent box - an overlay or a link cover that catches
    // the pointer but shows nothing of its own.
    const unset = (v) => !v || v === 'none' || v === 'normal';
    const isCatcher = (e) => {
      if (W.SVGElement && e instanceof SVGElement) return false;
      if (e.children.length || rootOf(e) || e.tagName.includes('-')) return false;
      if (/^(input|textarea|select|button|img|canvas|video|audio|iframe|embed|object|a|label)$/i.test(e.tagName)) return false;
      for (const n of Array.from(e.childNodes)) if (n.nodeType === 3 && n.textContent.trim()) return false;
      for (const pseudo of ['::before', '::after']) {
        if (!unset(getComputedStyle(e, pseudo).content)) return false;
      }
      const cs = getComputedStyle(e);
      for (const k of ['backgroundImage', 'boxShadow', 'outlineStyle', 'filter', 'backdropFilter', 'maskImage', 'webkitMaskImage']) {
        if (!unset(cs[k])) return false;
      }
      if (cs.backgroundColor && !/^rgba\(.*,\s*0\)$|^transparent$/.test(cs.backgroundColor)) return false;
      for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
        if (parseFloat(cs['border' + side + 'Width']) > 0 && cs['border' + side + 'Style'] !== 'none') return false;
      }
      return true;
    };
    // Elements of a tree whose inline pointer-events: none is !important -
    // no sheet outranks that. Read once per tree.
    const stubbornIn = new WeakMap();
    const stubborn = (scope) => {
      let list = stubbornIn.get(scope);
      if (!list) {
        list = Array.from(scope.querySelectorAll('[style*="pointer-events"]')).filter(
          (e) => e.style && e.style.getPropertyValue('pointer-events') === 'none' && e.style.getPropertyPriority('pointer-events') === 'important',
        );
        stubbornIn.set(scope, list);
      }
      return list;
    };
    // The hit in one tree (the document or a shadow root) with the forcing
    // sheet in. Without constructable sheets only the document gets the
    // pass, through a <style>.
    const forcedHit = (scope, x, y) => {
      if (!forceSheet && scope !== doc) return null;
      const held = stubborn(scope);
      for (const e of held) e.style.setProperty('pointer-events', 'auto', 'important');
      if (forceSheet) scope.adoptedStyleSheets = [...scope.adoptedStyleSheets, forceSheet];
      else (doc.head || doc.documentElement).appendChild(force);
      try { return scope.elementFromPoint(x, y); } finally {
        if (forceSheet) scope.adoptedStyleSheets = scope.adoptedStyleSheets.filter((s) => s !== forceSheet);
        else force.remove();
        for (const e of held) e.style.setProperty('pointer-events', 'none', 'important');
      }
    };
    // The forced hit replaces the normal one only from inside it - a
    // pointer-events: none layer over the page must not take the hover.
    const deeper = (t, forced) =>
      forced && forced !== t && forced !== host && t.contains(forced) && !isCatcher(forced) ? forced : t;
    const hitAt = (x, y) => {
      const stack = doc.elementsFromPoint(x, y).filter((e) => e !== host);
      let i = 0;
      while (i < stack.length - 1 && isCatcher(stack[i]) && !stack[i + 1].contains(stack[i])) i++;
      let t = stack[i] || null;
      if (!t) return null;
      if (t.firstElementChild) t = deeper(t, forcedHit(doc, x, y));
      for (let guard = 0; rootOf(t) && guard < 20; guard++) {
        const sr = rootOf(t);
        const inner = sr.elementFromPoint(x, y);
        if (!inner || inner === t || !sr.contains(inner)) break;
        t = inner.firstElementChild ? deeper(inner, forcedHit(sr, x, y)) : inner;
      }
      return t;
    };

    const esc = (s) => (W.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/[^\w-]/g, '\\$&'));
    const unique = (sel, scope) => {
      try { return scope.querySelectorAll(sel).length === 1; } catch (e) { return false; }
    };
    const part = (e, scope) => {
      let s = e.tagName.toLowerCase();
      for (const a of ['data-testid', 'data-test', 'data-cy']) {
        const v = e.getAttribute(a);
        if (v) return s + '[' + a + '="' + v.replace(/"/g, '\\"') + '"]';
      }
      if (e.id && unique('#' + esc(e.id), scope)) return '#' + esc(e.id);
      const cls = Array.from(e.classList).filter((c) => /^[A-Za-z_-][\w-]{0,40}$/.test(c)).slice(0, 2);
      if (cls.length) s += '.' + cls.map(esc).join('.');
      // parentNode: an element right under a shadow root has no parentElement.
      const p = e.parentNode;
      if (p && p.children) {
        const same = Array.from(p.children).filter((c) => c.tagName === e.tagName);
        if (same.length > 1) s += ':nth-of-type(' + (same.indexOf(e) + 1) + ')';
      }
      return s;
    };
    // The selector within the element's own tree (the document or a shadow root).
    const selectorIn = (el, scope) => {
      const parts = [];
      let e = el;
      while (e && e.nodeType === 1 && e !== doc.documentElement && parts.length < 7) {
        const p = part(e, scope);
        parts.unshift(p);
        const sel = parts.join(' > ');
        if (p.startsWith('#') || p.includes('[data-') || unique(sel, scope)) return sel;
        e = e.parentElement;
      }
      return parts.join(' > ');
    };
    const selectorOf = (el) => {
      const segs = [];
      for (let e = el, guard = 0; e && guard < 20; guard++) {
        const scope = e.getRootNode();
        segs.unshift(selectorIn(e, scope));
        e = scope !== doc && scope.host ? scope.host : null;
      }
      return segs.join(' >>> ');
    };
    const short = (e) => {
      const c = Array.from(e.classList).filter((x) => /^[A-Za-z_-][\w-]{0,30}$/.test(x))[0];
      return e.tagName.toLowerCase() + (c ? '.' + c : '');
    };
    const ROLES = { button: 'button', a: 'link', select: 'combobox', textarea: 'textbox', img: 'img', nav: 'navigation', main: 'main', form: 'form', ul: 'list', ol: 'list', li: 'listitem', table: 'table', dialog: 'dialog', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading' };
    const roleOf = (e) => {
      const r = e.getAttribute('role');
      if (r) return r;
      const t = e.tagName.toLowerCase();
      if (t === 'input') {
        const ty = (e.getAttribute('type') || 'text').toLowerCase();
        return ty === 'checkbox' || ty === 'radio' ? ty : ty === 'submit' || ty === 'button' ? 'button' : 'textbox';
      }
      if (t === 'a' && !e.hasAttribute('href')) return undefined;
      return ROLES[t];
    };
    const isField = (e) => /^(input|textarea|select)$/i.test(e.tagName) || e.isContentEditable;
    const nameOf = (e) => {
      const by = e.getAttribute('aria-labelledby');
      const labelled = by ? by.split(/\s+/).map((id) => { const n = doc.getElementById(id); return n ? n.textContent : ''; }).join(' ') : '';
      const v = e.getAttribute('aria-label') || labelled || e.getAttribute('alt') || e.getAttribute('title') || e.getAttribute('placeholder') || (isField(e) ? '' : e.innerText || '');
      return v.replace(/\s+/g, ' ').trim().slice(0, 160);
    };
    const htmlOf = (e) => {
      const strip = (n) => {
        if (n.nodeType !== 1) return;
        if (/^(input|textarea|select|option)$/i.test(n.tagName)) { n.removeAttribute('value'); if (n.tagName === 'TEXTAREA') n.textContent = ''; }
        n.removeAttribute('style');
        for (const c of Array.from(n.children)) strip(c);
      };
      let clone = e.cloneNode(true);
      strip(clone);
      let h = clone.outerHTML;
      if (h.length > 2000) {
        clone = e.cloneNode(false);
        strip(clone);
        const n = e.children.length;
        clone.innerHTML = n ? '<!-- ' + n + ' children -->' : (e.textContent || '').slice(0, 200);
        h = clone.outerHTML;
      }
      return h.slice(0, 4000);
    };
    const STYLE_KEYS = ['display', 'position', 'width', 'height', 'margin', 'padding', 'font-family', 'font-size', 'font-weight', 'line-height', 'color', 'background-color', 'border', 'border-radius', 'gap', 'z-index'];
    const stylesOf = (e) => {
      const cs = getComputedStyle(e);
      const out = {};
      for (const k of STYLE_KEYS) {
        let v = cs.getPropertyValue(k);
        if (!v) continue;
        if (k === 'font-family') v = v.split(',')[0].replace(/["']/g, '').trim();
        if ((k === 'margin' || k === 'padding') && v === '0px') continue;
        if (k === 'border' && /^0px|none/.test(v)) continue;
        if (k === 'background-color' && v === 'rgba(0, 0, 0, 0)') continue;
        if ((k === 'gap' || k === 'z-index') && (v === 'normal' || v === 'auto')) continue;
        out[k] = v;
      }
      return out;
    };
    const collect = (e) => {
      const r = e.getBoundingClientRect();
      const attributes = {};
      for (const a of Array.from(e.attributes)) attributes[a.name] = a.value;
      const path = [];
      let p = up(e);
      while (p && p !== doc.body && p !== doc.documentElement && path.length < 5) { path.unshift(short(p)); p = up(p); }
      const fw = frameworkInfo(e);
      return {
        url: location.href,
        title: doc.title,
        viewport: {
          width: W.innerWidth,
          height: W.innerHeight,
          dpr: W.devicePixelRatio,
          // A mobile page without a viewport tag is zoomed out: the rect is
          // in page pixels, the screen shows them scaled and panned.
          scale: W.visualViewport ? W.visualViewport.scale : 1,
          offsetX: W.visualViewport ? W.visualViewport.offsetLeft : 0,
          offsetY: W.visualViewport ? W.visualViewport.offsetTop : 0,
        },
        selector: selectorOf(e),
        path,
        tag: e.tagName,
        role: roleOf(e),
        name: nameOf(e),
        text: isField(e) ? '' : (e.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 1000),
        html: htmlOf(e),
        attributes,
        rect: { x: r.left, y: r.top, width: r.width, height: r.height },
        styles: stylesOf(e),
        components: fw.components,
        source: fw.source,
        stack: fw.stack,
      };
    };

    // quiet: the outline only - a frame the pointer is in labels its own hover.
    const place = (e, quiet) => {
      if (!e) { box.style.display = 'none'; label.style.display = 'none'; return; }
      const r = e.getBoundingClientRect();
      Object.assign(box.style, { display: 'block', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
      if (quiet) { label.style.display = 'none'; return; }
      const fw = frameworkInfo(e);
      label.children[0].textContent = short(e);
      label.children[1].textContent = fw.components[0] || '';
      label.children[1].style.display = fw.components[0] ? '' : 'none';
      label.children[2].textContent = Math.round(r.width) + ' × ' + Math.round(r.height);
      label.style.display = 'flex';
      const lh = label.offsetHeight || 20;
      const lw = label.offsetWidth || 120;
      const top = r.top - lh - 4 >= 0 ? r.top - lh - 4 : Math.min(r.bottom + 4, W.innerHeight - lh);
      const left = Math.max(0, Math.min(r.left, W.innerWidth - lw));
      label.style.top = top + 'px';
      label.style.left = left + 'px';
    };

    const opts = { capture: true };
    const swallow = (ev) => { ev.preventDefault(); ev.stopPropagation(); ev.stopImmediatePropagation(); };
    // One hit test per frame, however fast the pointer moves.
    let raf = 0;
    let at = null;
    const hover = () => {
      raf = 0;
      if (done || !at) return;
      const t = hitAt(at.x, at.y);
      if (!t || t === host || t === base) return;
      base = t;
      current = t;
      place(current);
    };
    const FRAME = /^(iframe|frame)$/i;
    // The frame element (in the document or any shadow root) showing win.
    const frameOf = (win) => {
      if (!win) return null;
      const walk = (scope, depth) => {
        for (const e of scope.querySelectorAll('*')) {
          if (FRAME.test(e.tagName) && e.contentWindow === win) return e;
          const sr = rootOf(e);
          if (sr && depth < 20) { const hit = walk(sr, depth + 1); if (hit) return hit; }
        }
        return null;
      };
      return walk(doc, 0);
    };
    // The pointer is over this document (not over a frame in it, not gone).
    let here = false;
    const arrived = () => {
      if (here) return;
      here = true;
      // A cross-site parent sees nothing of the pointer going into a frame.
      if (W.parent !== W) { try { W.parent.postMessage({ __d0PickerIn: true }, '*'); } catch (e) {} }
    };
    // The pointer left a frame for this document: a frame nested in another
    // process may hear nothing of it, so the news goes down the chain.
    const leftFrame = () => {
      if (!inFrame) return;
      try { inFrame.contentWindow.postMessage({ __d0PickerOut: true }, '*'); } catch (e) {}
      inFrame = null;
    };
    const gone = () => {
      leftFrame();
      here = false;
      base = null;
      place(null);
    };
    const onMove = (ev) => {
      leftFrame();
      arrived();
      at = { x: ev.clientX, y: ev.clientY };
      if (!raf) raf = requestAnimationFrame(hover);
    };
    // The pointer went into this frame element: outline it (its own picker
    // labels the hover in there) and pass the news further up.
    const enterFrame = (t) => {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      here = false;
      inFrame = t;
      base = t;
      current = t;
      place(t, true);
      if (W.parent !== W) { try { W.parent.postMessage({ __d0PickerIn: true }, '*'); } catch (e) {} }
    };
    // A same-process frame: this document still gets the frame element's mouseover.
    const onOver = (ev) => {
      const t = ev.target;
      if (t && t.nodeType === 1 && FRAME.test(t.tagName)) enterFrame(t);
      else arrived();
    };
    // Out of this document altogether: drop the outline (base too, so coming
    // back over the same element draws it again).
    const onOut = (ev) => {
      if (!ev.relatedTarget) gone();
    };
    // A press may come before the frame that reads the last move (or with no
    // move at all, a tap): hit-test where it happened first. A click the
    // keyboard made (detail 0) has no point and keeps the hover.
    const syncTo = (ev) => {
      if (ev.detail === 0 && ev.type === 'click') return;
      if (!raf && at && at.x === ev.clientX && at.y === ev.clientY) return;
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      at = { x: ev.clientX, y: ev.clientY };
      hover();
    };
    // ↑ / Alt: the parent; ↓: back toward the hovered element. True = taken.
    const keyAction = (key, repeat) => {
      if (key !== 'ArrowUp' && key !== 'ArrowDown' && key !== 'Alt') return false;
      // The keyboard stays in the focused frame: hand the step to the frame
      // the pointer is in.
      if (inFrame) {
        try { inFrame.contentWindow.postMessage({ __d0PickerKey: key, repeat: repeat === true }, '*'); } catch (e) {}
        return true;
      }
      if (!current) return false;
      if (key === 'ArrowUp' || (key === 'Alt' && !repeat)) {
        const parent = up(current);
        if (parent && parent !== doc.documentElement) { current = parent; place(current); }
      } else if (key === 'ArrowDown') {
        let down = base;
        while (down && up(down) && up(down) !== current) down = up(down);
        if (down && down !== current && within(current, down)) { current = down; place(current); }
      }
      return true;
    };
    const onKey = (ev) => {
      if (ev.key === 'Escape') { swallow(ev); finish(null); return; }
      if (keyAction(ev.key, ev.repeat)) swallow(ev);
    };
    // From the parent frame: a key step (keyAction, one level up). From a
    // child frame: the pointer went into it.
    const onMessage = (ev) => {
      const d = ev.data;
      if (!d || typeof d !== 'object') return;
      const fromParent = W.parent !== W && ev.source === W.parent;
      if (typeof d.__d0PickerKey === 'string') {
        if (!fromParent) return;
        ev.stopImmediatePropagation();
        keyAction(d.__d0PickerKey, d.repeat === true);
      } else if (d.__d0PickerOut === true) {
        if (!fromParent) return;
        ev.stopImmediatePropagation();
        gone();
      } else if (d.__d0PickerIn === true) {
        const f = frameOf(ev.source);
        if (!f) return;
        ev.stopImmediatePropagation();
        if (inFrame !== f) enterFrame(f);
      }
    };
    const pick = (more) => {
      if (done || !current) return;
      const payload = collect(current);
      payload.more = more === true;
      finish(payload);
    };
    const onClick = (ev) => { swallow(ev); syncTo(ev); pick(ev.shiftKey); };
    // A disabled control gets the release but never the click that follows
    // it in the same dispatch; pick on the release once no click came. A
    // tap's click (and its mousedown / mouseup) come after that timeout:
    // lingering keeps swallowing them for a moment after the pick.
    let lingering = false;
    const onRelease = (ev) => {
      swallow(ev);
      if (ev.button !== 0) return;
      syncTo(ev);
      const more = ev.shiftKey;
      setTimeout(() => {
        if (done) return;
        lingering = true;
        pick(more);
      }, 0);
    };
    const EVENTS = ['mousedown', 'mouseup', 'pointerdown', 'dblclick', 'contextmenu'];
    const LATE = ['click', ...EVENTS];
    // After a release pick: the tap's own late events, unless a new picker
    // already runs (it swallows them itself).
    const late = (ev) => {
      if (W.__d0Picker) { for (const e of LATE) W.removeEventListener(e, late, opts); return; }
      swallow(ev);
    };
    let done = false;
    function finish(value) {
      if (done) return;
      done = true;
      W.removeEventListener('mousemove', onMove, opts);
      W.removeEventListener('mouseover', onOver, opts);
      W.removeEventListener('mouseout', onOut, opts);
      W.removeEventListener('message', onMessage, opts);
      W.removeEventListener('keydown', onKey, opts);
      W.removeEventListener('click', onClick, opts);
      W.removeEventListener('pointerup', onRelease, opts);
      if (raf) cancelAnimationFrame(raf);
      for (const e of EVENTS) W.removeEventListener(e, swallow, opts);
      if (lingering) {
        for (const e of LATE) W.addEventListener(e, late, opts);
        setTimeout(() => { for (const e of LATE) W.removeEventListener(e, late, opts); }, 600);
      }
      host.remove();
      cursor.remove();
      force.remove();
      if (forceSheet) doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter((s) => s !== forceSheet);
      W.__d0Picker = undefined;
      // Two frames: the overlay is off screen before main captures the crop.
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(value)));
    }
    W.addEventListener('mousemove', onMove, opts);
    W.addEventListener('mouseover', onOver, opts);
    W.addEventListener('mouseout', onOut, opts);
    W.addEventListener('message', onMessage, opts);
    W.addEventListener('keydown', onKey, opts);
    W.addEventListener('click', onClick, opts);
    W.addEventListener('pointerup', onRelease, opts);
    for (const e of EVENTS) W.addEventListener(e, swallow, opts);
    W.__d0Picker = {
      cancel: () => finish(null),
      // A closed shadow root main read through the debugger: hover into it
      // from now on, starting with where the pointer is.
      addRoot: (h, r) => {
        if (done || !h || !r || !W.ShadowRoot || !(r instanceof ShadowRoot) || r.host !== h) return;
        if (closedRoots.has(h)) return;
        closedRoots.set(h, r);
        if (at && !raf) { base = null; raf = requestAnimationFrame(hover); }
      },
    };
  });
})()`;

/** Starts picking; the promise `executeJavaScript` returns resolves with the pick. */
export function pickerScript(): string {
  return PICKER;
}

/** Ends a pick in progress (the pending promise resolves with null). */
export const CANCEL_PICK_SCRIPT = 'window.__d0Picker && window.__d0Picker.cancel(); undefined';

/** `frame`: the stripped URL of the iframe the element is in (none = the page). */
export type MarkerSpec = { n: number; selector: string; frame?: string };

/**
 * Draw the review's numbered markers, replacing any drawn before; an empty
 * list removes them. Markers follow their element on scroll and resize, and
 * one whose selector no longer matches is simply not drawn.
 */
export function markersScript(markers: MarkerSpec[]): string {
  const list = JSON.stringify(
    markers
      .filter((m) => Number.isInteger(m.n) && typeof m.selector === 'string')
      .slice(0, 50)
      .map((m) => ({ n: m.n, selector: m.selector.slice(0, 600) })),
  );
  return String.raw`(() => {
  const W = window;
  if (W.__d0Markers) W.__d0Markers.remove();
  const list = ${list};
  if (!list.length) return;
  const host = document.createElement('d0-markers');
  host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483646;pointer-events:none;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = '<style>.m{position:fixed;width:20px;height:20px;border-radius:999px;background:#a8c945;color:#141414;font:700 11px/20px ui-monospace,Menlo,monospace;text-align:center;box-shadow:0 0 0 2px #141414}.o{position:fixed;box-sizing:border-box;border:1px solid rgba(168,201,69,.6);border-radius:2px}</style>';
  // Closed shadow roots main handed over, by host (addRoot below).
  const roots = new WeakMap();
  // A shadow-piercing selector: each ' >>> ' steps into the matched host's root.
  const find = (sel) => {
    let scope = document;
    let el = null;
    for (const s of sel.split(' >>> ')) {
      el = scope ? scope.querySelector(s) : null;
      if (!el) return null;
      scope = el.shadowRoot || roots.get(el) || null;
    }
    return el;
  };
  const items = list.map((m) => {
    const o = document.createElement('div'); o.className = 'o';
    const d = document.createElement('div'); d.className = 'm'; d.textContent = String(m.n);
    root.append(o, d);
    return { m, o, d };
  });
  const layout = () => {
    for (const it of items) {
      let el = null;
      try { el = find(it.m.selector); } catch (e) {}
      if (!el) { it.o.style.display = it.d.style.display = 'none'; continue; }
      const r = el.getBoundingClientRect();
      it.o.style.display = it.d.style.display = 'block';
      Object.assign(it.o.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
      Object.assign(it.d.style, { left: Math.max(2, r.left - 10) + 'px', top: Math.max(2, r.top - 10) + 'px' });
    }
  };
  let raf = 0;
  const schedule = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; layout(); }); };
  document.documentElement.appendChild(host);
  layout();
  W.addEventListener('scroll', schedule, true);
  W.addEventListener('resize', schedule);
  const mo = new MutationObserver(schedule);
  mo.observe(document.body || document.documentElement, { subtree: true, childList: true, attributes: true });
  W.__d0Markers = {
    remove: () => { W.removeEventListener('scroll', schedule, true); W.removeEventListener('resize', schedule); mo.disconnect(); host.remove(); W.__d0Markers = undefined; },
    addRoot: (h, r) => { if (h && r && W.ShadowRoot && r instanceof ShadowRoot && r.host === h) { roots.set(h, r); schedule(); } },
  };
})(); undefined`;
}

/**
 * Whether a frame may hold a closed shadow root: a custom element whose root
 * the page cannot see, in the document or any open root. Main asks the
 * debugger only then (pick-frames.ts › adoptClosedRoots).
 */
export const UNOPENED_HOSTS_SCRIPT = String.raw`(() => {
  const walk = (scope, depth) => {
    for (const e of scope.querySelectorAll('*')) {
      if (e.shadowRoot) { if (depth < 20 && walk(e.shadowRoot, depth + 1)) return true; }
      else if (e.localName.includes('-')) return true;
    }
    return false;
  };
  return walk(document, 0);
})()`;

/**
 * Run (by the debugger) on a closed ShadowRoot: hand it to the picker and the
 * markers of its frame, if they run.
 */
export const ADOPT_ROOT_FUNCTION = String.raw`function () {
  const W = this.ownerDocument && this.ownerDocument.defaultView;
  // Our own overlays' roots are closed too; nothing to pick in them.
  if (!W || /^d0-(picker|markers)$/.test(this.host.localName)) return false;
  if (W.__d0Picker && W.__d0Picker.addRoot) W.__d0Picker.addRoot(this.host, this);
  if (W.__d0Markers && W.__d0Markers.addRoot) W.__d0Markers.addRoot(this.host, this);
  return true;
}`;

/**
 * Where a child frame sits in its parent, in three steps (pick-frames.ts ›
 * frameOffset): the parent listens for a message carrying `token`, the
 * child posts it, and the parent answers with the content box of the frame
 * element whose window sent it, and its scale (`sx` / `sy`: a CSS transform)
 * - the only way to name a cross-origin frame from either side. Null when no
 * frame element matches within 2 s.
 */
export function frameProbeListenScript(token: string): string {
  const t = JSON.stringify(token);
  return String.raw`(() => {
  const W = window;
  const T = ${t};
  const probes = W.__d0FrameProbes || (W.__d0FrameProbes = {});
  probes[T] = new Promise((resolve) => {
    let timer = 0;
    const onMessage = (e) => {
      if (!e.data || e.data.__d0FrameProbe !== T || !e.source) return;
      e.stopImmediatePropagation();
      W.removeEventListener('message', onMessage, true);
      clearTimeout(timer);
      // The frame element, in the document or an open shadow root.
      const find = (scope, depth) => {
        for (const el of scope.querySelectorAll('*')) {
          if (/^(iframe|frame)$/i.test(el.tagName) && el.contentWindow === e.source) return el;
          if (el.shadowRoot && depth < 20) { const hit = find(el.shadowRoot, depth + 1); if (hit) return hit; }
        }
        return null;
      };
      const f = find(document, 0);
      if (!f) { resolve(null); return; }
      // A CSS transform (or zoom) scales the frame: its drawn box over its
      // layout size. The content box starts past the scaled border and padding.
      const r = f.getBoundingClientRect();
      const cs = getComputedStyle(f);
      const sx = f.offsetWidth ? r.width / f.offsetWidth : 1;
      const sy = f.offsetHeight ? r.height / f.offsetHeight : 1;
      resolve({
        x: r.left + (f.clientLeft + parseFloat(cs.paddingLeft || '0')) * sx,
        y: r.top + (f.clientTop + parseFloat(cs.paddingTop || '0')) * sy,
        sx,
        sy,
      });
    };
    W.addEventListener('message', onMessage, true);
    timer = setTimeout(() => { W.removeEventListener('message', onMessage, true); resolve(null); }, 2000);
  });
})(); undefined`;
}

export function frameProbePostScript(token: string): string {
  return `window.parent.postMessage({ __d0FrameProbe: ${JSON.stringify(token)} }, '*'); undefined`;
}

export function frameProbeReadScript(token: string): string {
  const t = JSON.stringify(token);
  return `(() => { const p = window.__d0FrameProbes || {}; const v = p[${t}] || null; delete p[${t}]; return v; })()`;
}

/** The top page's viewport, for a pick made in one of its frames. */
export const VIEWPORT_SCRIPT = String.raw`(() => ({
  width: innerWidth,
  height: innerHeight,
  dpr: devicePixelRatio,
  scale: visualViewport ? visualViewport.scale : 1,
  offsetX: visualViewport ? visualViewport.offsetLeft : 0,
  offsetY: visualViewport ? visualViewport.offsetTop : 0,
}))()`;
