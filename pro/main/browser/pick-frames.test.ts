import { describe, expect, it, vi } from 'vitest';
import {
  FramePick,
  adoptClosedRoots,
  adoptClosedRootsEverywhere,
  closedRootIds,
  framePlacement,
  placeRect,
  type CdpConnection,
  type PickFrame,
} from './pick-frames';

const never = new Promise<unknown>(() => {});

const frame = (
  run: (code: string) => Promise<unknown>,
  parent: PickFrame | null = null,
  url = 'http://localhost:5173/',
): PickFrame => ({ url, parent, executeJavaScript: vi.fn(run) });

const firstAnswer = (frames: PickFrame[], script: string) => {
  const pick = new FramePick(script);
  pick.start(frames);
  return pick.answer;
};

describe('FramePick', () => {
  it('takes the frame that answered, even when another refused', async () => {
    const page = frame(() => Promise.reject(new Error('blocked')));
    const story = frame(() => Promise.resolve({ tag: 'BUTTON' }), page);
    const idle = frame(() => never, page);
    expect(await firstAnswer([page, story, idle], 'pick')).toEqual({
      frame: story,
      raw: { tag: 'BUTTON' },
    });
  });

  it('passes an Esc (null) on as the answer', async () => {
    const page = frame(() => Promise.resolve(null));
    expect(await firstAnswer([page, frame(() => never)], 'pick')).toEqual({
      frame: page,
      raw: null,
    });
  });

  it('is refused only once every frame refused', async () => {
    const refuse = () => Promise.reject(new Error('blocked'));
    expect(await firstAnswer([frame(refuse), frame(refuse)], 'pick')).toBe('refused');
    expect(await firstAnswer([], 'pick')).toBe('refused');
    const throws: PickFrame = {
      url: '',
      parent: null,
      executeJavaScript: () => {
        throw new Error('frame gone');
      },
    };
    expect(await firstAnswer([throws], 'pick')).toBe('refused');
  });

  it('lets a frame that loaded mid-pick answer, and runs a navigated one again', async () => {
    let answer!: (v: unknown) => void;
    const page = frame(() => never);
    const late = frame(() => new Promise((r) => (answer = r)), page);
    const pick = new FramePick('pick');
    pick.start([page]);
    expect(pick.add(late)).toBe(true);
    // Still running there: not twice.
    expect(pick.add(late)).toBe(false);
    answer({ tag: 'A' });
    expect(await pick.answer).toEqual({ frame: late, raw: { tag: 'A' } });
    expect(pick.frames).toEqual([page, late]);
    // Settled: nothing joins any more.
    expect(pick.add(frame(() => never))).toBe(false);
  });

  it('reads a run that came back with nothing as a frame gone, not as an Esc', async () => {
    // A document unloading under executeJavaScript; the picker itself always
    // answers null or a pick.
    let reload!: (v: unknown) => void;
    const story = frame(() => new Promise((r) => (reload = r)));
    const page = frame(() => never);
    const pick = new FramePick('pick');
    pick.start([page, story]);
    reload(undefined);
    // The navigated frame runs it again and answers.
    const again = frame(() => Promise.resolve(null));
    pick.add(again);
    expect(await pick.answer).toEqual({ frame: again, raw: null });
  });
});

describe('framePlacement', () => {
  /** A parent that places its child at `at`; the probe's three steps are told apart. */
  const placing = (at: unknown, parent: PickFrame | null = null): PickFrame =>
    frame(async (code) => (code.includes('__d0FrameProbes || {}') ? at : undefined), parent);

  it('adds up every level between the frame and the page', async () => {
    const page = placing({ x: 100, y: 40 });
    const outer = placing({ x: 8, y: 12 }, page);
    const inner = frame(async () => undefined, outer);
    let n = 0;
    expect(await framePlacement(inner, () => `t${++n}`)).toEqual({
      x: 108,
      y: 52,
      scaleX: 1,
      scaleY: 1,
    });
    // Listen in the parent, post from the child, read in the parent - in that
    // order, or the message lands before anyone listens.
    const calls = (f: PickFrame) => (f.executeJavaScript as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls(outer)[0][0]).toContain('addEventListener');
    expect(calls(inner)[0][0]).toContain('postMessage');
    expect(calls(outer)[1][0]).toContain('__d0FrameProbes || {}');
  });

  it('scales through a transformed frame, outer scale over inner offset', async () => {
    // The page shows its frame at half size from (100, 40); that frame shows
    // its own at (8, 12) of ITS pixels - (104, 46) on the page.
    const page = placing({ x: 100, y: 40, sx: 0.5, sy: 0.5 });
    const outer = placing({ x: 8, y: 12 }, page);
    const inner = frame(async () => undefined, outer);
    const at = await framePlacement(inner);
    expect(at).toEqual({ x: 104, y: 46, scaleX: 0.5, scaleY: 0.5 });
    expect(placeRect({ x: 10, y: 20, width: 40, height: 10 }, at!)).toEqual({
      x: 109,
      y: 56,
      width: 20,
      height: 5,
    });
  });

  it('is identity for the page itself and null when a level cannot be placed', async () => {
    expect(await framePlacement(frame(async () => undefined))).toEqual({
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
    });
    const page = placing(null);
    expect(await framePlacement(frame(async () => undefined, page))).toBeNull();
    const refusing = frame(() => Promise.reject(new Error('blocked')));
    expect(await framePlacement(frame(async () => undefined, refusing))).toBeNull();
    // A nonsense scale reads as none.
    const odd = placing({ x: 1, y: 2, sx: -3, sy: Number.NaN });
    expect(await framePlacement(frame(async () => undefined, odd))).toEqual({
      x: 1,
      y: 2,
      scaleX: 1,
      scaleY: 1,
    });
  });
});

describe('closedRootIds', () => {
  it('finds closed roots under open roots and inside frame documents', () => {
    const tree = {
      children: [
        {
          shadowRoots: [
            {
              shadowRootType: 'open',
              backendNodeId: 1,
              children: [{ shadowRoots: [{ shadowRootType: 'closed', backendNodeId: 2 }] }],
            },
          ],
        },
        {
          contentDocument: {
            children: [{ shadowRoots: [{ shadowRootType: 'closed', backendNodeId: 3 }] }],
          },
        },
        // A built-in control's own root is no page component's.
        { shadowRoots: [{ shadowRootType: 'user-agent', backendNodeId: 4 }] },
      ],
    };
    expect(closedRootIds(tree).sort()).toEqual([2, 3]);
    expect(closedRootIds(null)).toEqual([]);
  });
});

describe('adoptClosedRoots', () => {
  it('hands each closed root over and releases its handles, past a root that went away', async () => {
    const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'DOM.getDocument')
        return {
          root: {
            shadowRoots: [
              { shadowRootType: 'closed', backendNodeId: 7 },
              { shadowRootType: 'closed', backendNodeId: 8 },
            ],
          },
        };
      if (method === 'DOM.resolveNode') {
        if (params?.backendNodeId === 7) throw new Error('No node with given id found');
        return { object: { objectId: `root-${String(params?.backendNodeId)}` } };
      }
      if (method === 'Runtime.callFunctionOn') return { result: { value: true } };
      return {};
    });
    expect(await adoptClosedRoots(send)).toBe(1);
    expect(send).toHaveBeenCalledWith(
      'Runtime.callFunctionOn',
      expect.objectContaining({ objectId: 'root-8' }),
    );
    expect(send).toHaveBeenLastCalledWith('Runtime.releaseObjectGroup', expect.anything());
  });
});

describe('adoptClosedRootsEverywhere', () => {
  it("reaches cross-site frames' processes, nested ones too, and closes what it opened", async () => {
    const listeners = new Set<(m: string, p: unknown, sid?: string) => void>();
    const emit = (m: string, p: unknown, sid?: string) => listeners.forEach((fn) => fn(m, p, sid));
    const attach = (sessionId: string, type = 'iframe') =>
      emit('Target.attachedToTarget', { sessionId, targetInfo: { type } });
    const roots: Record<string, number> = { page: 1, s1: 2, s2: 3 };
    const send = vi.fn(async (method: string, params?: Record<string, unknown>, sid?: string) => {
      const where = sid ?? 'page';
      if (method === 'Target.setAutoAttach' && params?.autoAttach) {
        // Chromium reports the targets there before it answers.
        if (where === 'page') {
          attach('s1');
          attach('w1', 'worker');
        }
        if (where === 's1') attach('s2');
      }
      if (method === 'DOM.getDocument')
        return {
          root: { shadowRoots: [{ shadowRootType: 'closed', backendNodeId: roots[where] }] },
        };
      if (method === 'DOM.resolveNode') return { object: { objectId: `${where}-root` } };
      if (method === 'Runtime.callFunctionOn') return { result: { value: true } };
      return {};
    });
    const cdp: CdpConnection = {
      command: send,
      onEvent: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    expect(await adoptClosedRootsEverywhere(cdp)).toBe(3);
    expect(send).toHaveBeenCalledWith('DOM.getDocument', expect.anything(), 's2');
    // Never a worker's session; every opened one closed, auto-attach off.
    expect(send).not.toHaveBeenCalledWith('DOM.getDocument', expect.anything(), 'w1');
    expect(send).toHaveBeenCalledWith('Target.detachFromTarget', { sessionId: 's1' });
    expect(send).toHaveBeenCalledWith('Target.detachFromTarget', { sessionId: 's2' });
    expect(send).toHaveBeenCalledWith(
      'Target.setAutoAttach',
      expect.objectContaining({ autoAttach: false }),
    );
    expect(listeners.size).toBe(0);
  });
});
