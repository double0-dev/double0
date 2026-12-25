/**
 * The element picker across a page's frames and closed shadow roots
 * (picker-script.ts has the in-page half). Electron-free: browser.ts hands in
 * the guest's frames (`WebFrameMain`) and a debugger `send`.
 *
 * - Every frame runs its own picker; the frame the user clicked (or pressed
 *   Esc) in answers first, and the rest are cancelled (`FramePick`). A frame
 *   that loads while the pick runs (a new iframe, one that navigated) joins.
 * - A pick made in an iframe is in that frame's coordinates:
 *   `framePlacement` walks up to the page, asking each parent where its
 *   frame element's content box sits and how far a CSS transform scales it.
 * - A closed shadow root is out of every page script's reach; the debugger
 *   sees it, and `adoptClosedRoots` hands each one to the picker and the
 *   markers running in its frame - in every process of the page
 *   (`adoptClosedRootsEverywhere`: a cross-site iframe is a target of its
 *   own).
 */

import { randomUUID } from 'node:crypto';
import {
  ADOPT_ROOT_FUNCTION,
  frameProbeListenScript,
  frameProbePostScript,
  frameProbeReadScript,
} from './picker-script';

/** A frame of the guest page, as main drives it (Electron's `WebFrameMain`). */
export type PickFrame = {
  readonly url: string;
  readonly parent: PickFrame | null;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
};

export type FrameAnswer = { frame: PickFrame; raw: unknown };

/**
 * One pick across the page's frames: each frame added runs `script`; the
 * first to answer (a pick, or null for Esc / cancel) settles `answer`, and
 * it is 'refused' once no frame still runs it. A frame that goes away
 * mid-pick (its run rejects, or comes back undefined - a picker never
 * answers that) just stops counting.
 */
export class FramePick {
  readonly answer: Promise<FrameAnswer | 'refused'>;
  private readonly running = new Set<PickFrame>();
  private readonly tried = new Set<PickFrame>();
  private settle!: (v: FrameAnswer | 'refused') => void;
  private settled = false;

  constructor(private readonly script: string) {
    this.answer = new Promise((resolve) => (this.settle = resolve));
  }

  /** Every frame the pick ran in (to call the rest off once one answered). */
  get frames(): PickFrame[] {
    return [...this.tried];
  }

  start(frames: readonly PickFrame[]): void {
    for (const f of frames) this.add(f);
    if (this.running.size === 0) this.finish('refused');
  }

  /**
   * Run the picker in a frame that loaded since (again for one that
   * navigated: its old document's picker is gone). False once settled.
   */
  add(frame: PickFrame): boolean {
    if (this.settled || this.running.has(frame)) return false;
    this.tried.add(frame);
    this.running.add(frame);
    let run: Promise<unknown>;
    try {
      run = frame.executeJavaScript(this.script, true);
    } catch (e) {
      run = Promise.reject(e);
    }
    const gone = () => {
      this.running.delete(frame);
      if (this.running.size === 0) this.finish('refused');
    };
    run.then((raw) => (raw === undefined ? gone() : this.finish({ frame, raw })), gone);
    return true;
  }

  private finish(v: FrameAnswer | 'refused'): void {
    if (this.settled) return;
    this.settled = true;
    this.settle(v);
  }
}

/** A frame's viewport on the page: page = x + scaleX * local (likewise y). */
export type Placement = { x: number; y: number; scaleX: number; scaleY: number };

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** One level's answer from the probe: where the content box starts, and its scale. */
const levelOf = (v: unknown): Placement | null => {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  if (!finite(o.x) || !finite(o.y)) return null;
  const scale = (s: unknown): number => (finite(s) && s > 0 && s < 100 ? s : 1);
  return { x: o.x, y: o.y, scaleX: scale(o.sx), scaleY: scale(o.sy) };
};

/**
 * Where `frame`'s viewport sits in the top page's (CSS px) and how much it is
 * scaled (a CSS transform or zoom on a frame element), or null when a level
 * could not be placed (a parent that refuses scripts). A rotation or skew is
 * read as its bounding box.
 */
export async function framePlacement(
  frame: PickFrame,
  newToken: () => string = randomUUID,
): Promise<Placement | null> {
  let total: Placement = { x: 0, y: 0, scaleX: 1, scaleY: 1 };
  for (let f = frame; f.parent; f = f.parent) {
    const parent = f.parent;
    const token = newToken();
    try {
      await parent.executeJavaScript(frameProbeListenScript(token));
      await f.executeJavaScript(frameProbePostScript(token));
      const level = levelOf(await parent.executeJavaScript(frameProbeReadScript(token)));
      if (!level) return null;
      total = {
        x: level.x + level.scaleX * total.x,
        y: level.y + level.scaleY * total.y,
        scaleX: level.scaleX * total.scaleX,
        scaleY: level.scaleY * total.scaleY,
      };
    } catch {
      return null;
    }
  }
  return total;
}

/** A rect in a frame's viewport, on the page. */
export function placeRect<R extends { x: number; y: number; width: number; height: number }>(
  rect: R,
  at: Placement,
): R {
  return {
    ...rect,
    x: at.x + at.scaleX * rect.x,
    y: at.y + at.scaleY * rect.y,
    width: rect.width * at.scaleX,
    height: rect.height * at.scaleY,
  };
}

/** The part of a CDP `DOM.Node` the walk reads. */
type CdpNode = {
  backendNodeId?: number;
  shadowRootType?: string;
  children?: CdpNode[];
  shadowRoots?: CdpNode[];
  contentDocument?: CdpNode;
};

/** backendNodeIds of every closed shadow root in a pierced document tree. */
export function closedRootIds(root: unknown, limit = 200): number[] {
  const out: number[] = [];
  const stack: CdpNode[] = root && typeof root === 'object' ? [root as CdpNode] : [];
  while (stack.length && out.length < limit) {
    const n = stack.pop()!;
    for (const sr of n.shadowRoots ?? []) {
      if (sr.shadowRootType === 'closed' && Number.isInteger(sr.backendNodeId))
        out.push(sr.backendNodeId!);
      stack.push(sr);
    }
    if (n.contentDocument) stack.push(n.contentDocument);
    for (const c of n.children ?? []) stack.push(c);
  }
  return out.slice(0, limit);
}

export type CdpSend = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

/** The guest's debugger, with flattened sessions (Electron's `debugger`). */
export type CdpConnection = {
  command: (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ) => Promise<unknown>;
  /** Listen to every event, of every session; returns the unsubscribe. */
  onEvent: (fn: (method: string, params: unknown, sessionId?: string) => void) => () => void;
};

const GROUP = 'd0-picker-roots';

/**
 * Hand every closed shadow root of the page (and its same-process frames) to
 * the picker and markers running there. Returns how many were handed over.
 */
export async function adoptClosedRoots(send: CdpSend): Promise<number> {
  const doc = (await send('DOM.getDocument', { depth: -1, pierce: true })) as { root?: unknown };
  const ids = closedRootIds(doc?.root);
  let adopted = 0;
  try {
    for (const backendNodeId of ids) {
      try {
        const res = (await send('DOM.resolveNode', { backendNodeId, objectGroup: GROUP })) as {
          object?: { objectId?: string };
        };
        const objectId = res?.object?.objectId;
        if (!objectId) continue;
        const done = (await send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: ADOPT_ROOT_FUNCTION,
          returnByValue: true,
          silent: true,
        })) as { result?: { value?: unknown } };
        if (done?.result?.value === true) adopted++;
      } catch {
        // A node gone since the read: the rest still count.
      }
    }
  } finally {
    await send('Runtime.releaseObjectGroup', { objectGroup: GROUP }).catch(() => {});
  }
  return adopted;
}

const AUTO_ATTACH = { waitForDebuggerOnStart: false, flatten: true };

/**
 * `adoptClosedRoots` in the page's own process and in every cross-site
 * iframe's (each a target of its own, reached through auto-attach). The
 * sessions it opened are closed again, and auto-attach turned back off.
 */
export async function adoptClosedRootsEverywhere(cdp: CdpConnection): Promise<number> {
  let adopted = await adoptClosedRoots((m, p) => cdp.command(m, p)).catch(() => 0);
  const sessions: string[] = [];
  const off = cdp.onEvent((method, params) => {
    if (method !== 'Target.attachedToTarget') return;
    const p = params as { sessionId?: unknown; targetInfo?: { type?: unknown } };
    if (typeof p?.sessionId === 'string' && p.targetInfo?.type === 'iframe')
      sessions.push(p.sessionId);
  });
  try {
    // Chromium reports the iframes already there before it answers.
    await cdp.command('Target.setAutoAttach', { autoAttach: true, ...AUTO_ATTACH });
    // The list grows while it is walked: a cross-site frame inside one.
    for (let i = 0; i < sessions.length && i < 50; i++) {
      const sid = sessions[i];
      await cdp
        .command('Target.setAutoAttach', { autoAttach: true, ...AUTO_ATTACH }, sid)
        .catch(() => {});
      adopted += await adoptClosedRoots((m, p) => cdp.command(m, p, sid)).catch(() => 0);
    }
  } finally {
    off();
    await cdp
      .command('Target.setAutoAttach', { autoAttach: false, ...AUTO_ATTACH })
      .catch(() => {});
    for (const sessionId of sessions)
      await cdp.command('Target.detachFromTarget', { sessionId }).catch(() => {});
  }
  return adopted;
}
