import { useCallback, useRef, useState } from 'react';
import type { WorkspaceLayout } from '@renderer/lib/workspace/layout';
import { chatAcceptsImages, chatActions } from '../chat/chat-store';
import { reviewTarget } from '../changes/review-store';
import { cropRect, formatDevicePick, hitTest, pickNodes, type PickNode } from './device-pick';

/**
 * The device tab's "Select element" (the browser tab's picker, for a phone):
 * the screen's tree is read once when picking starts, the pointer highlights
 * the element under it, a click turns it into a draft - the element, a crop
 * of the live screen, a comment - that goes to the session's agent the way a
 * browser pick does.
 */

export type PickDraft = { pick: PickNode; image: string | null };

export type DevicePick = {
  picking: boolean;
  loading: boolean;
  hovered: PickNode | null;
  draft: PickDraft | null;
  sending: boolean;
  toggle(): void;
  stop(): void;
  hover(p: { x: number; y: number } | null): void;
  select(p: { x: number; y: number }): void;
  send(comment: string): Promise<boolean>;
  discard(): void;
};

/** The refusal of an agent that takes no images (the browser review's rule). */
const NO_IMAGES = /doesn't accept images/i;

export function useDevicePick(opts: {
  deviceId: string | null;
  deviceName: string | null;
  sessionId: string | null;
  canvas: () => HTMLCanvasElement | null;
  layout: () => WorkspaceLayout | null;
  onError: (text: string) => void;
}): DevicePick {
  const [picking, setPicking] = useState(false);
  const [loading, setLoading] = useState(false);
  const [hovered, setHovered] = useState<PickNode | null>(null);
  const [draft, setDraft] = useState<PickDraft | null>(null);
  const [sending, setSending] = useState(false);
  const nodes = useRef<PickNode[]>([]);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const stop = useCallback(() => {
    setPicking(false);
    setHovered(null);
  }, []);

  const toggle = useCallback(() => {
    if (picking) return stop();
    const id = optsRef.current.deviceId;
    const api = window.api?.devices;
    if (!id || !api) return;
    setDraft(null);
    setLoading(true);
    void api.tree(id).then((r) => {
      setLoading(false);
      if ('error' in r) return optsRef.current.onError(r.error);
      nodes.current = pickNodes(r.tree);
      setPicking(true);
    });
  }, [picking, stop]);

  const hover = useCallback((p: { x: number; y: number } | null) => {
    setHovered(p ? hitTest(nodes.current, p) : null);
  }, []);

  const select = useCallback(
    (p: { x: number; y: number }) => {
      const hit = hitTest(nodes.current, p);
      if (!hit) return;
      let image: string | null = null;
      const canvas = optsRef.current.canvas();
      if (canvas && canvas.width > 0) {
        try {
          const r = cropRect(hit.frame, canvas);
          const out = document.createElement('canvas');
          out.width = r.sw;
          out.height = r.sh;
          out.getContext('2d')?.drawImage(canvas, r.sx, r.sy, r.sw, r.sh, 0, 0, r.sw, r.sh);
          image = out.toDataURL('image/png').split(',')[1] ?? null;
        } catch {
          image = null;
        }
      }
      setDraft({ pick: hit, image });
      stop();
    },
    [stop],
  );

  const send = useCallback(
    async (comment: string): Promise<boolean> => {
      const { sessionId, deviceName, layout, onError } = optsRef.current;
      if (!draft || !sessionId) return false;
      const target = reviewTarget(sessionId, layout());
      if (!target) {
        onError('No agent in this session.');
        return false;
      }
      setSending(true);
      const go = async (withImage: boolean): Promise<{ ok: boolean; error?: string }> => {
        const text = formatDevicePick({
          device: deviceName ?? 'the device',
          pick: draft.pick,
          comment,
          withImage,
        });
        try {
          const res = await chatActions.prompt(
            target.key,
            text,
            withImage && draft.image ? [{ mimeType: 'image/png', data: draft.image }] : [],
          );
          return res?.ok
            ? { ok: true }
            : { ok: false, error: res?.error || 'The agent did not take it.' };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      };
      const withImage = !!draft.image && chatAcceptsImages(target.key);
      let res = await go(withImage);
      if (!res.ok && withImage && res.error && NO_IMAGES.test(res.error)) res = await go(false);
      setSending(false);
      if (!res.ok) {
        onError(res.error ?? 'The agent did not take it.');
        return false;
      }
      setDraft(null);
      onError('Sent to the agent');
      return true;
    },
    [draft],
  );

  return {
    picking,
    loading,
    hovered,
    draft,
    sending,
    toggle,
    stop,
    hover,
    select,
    send,
    discard: () => setDraft(null),
  };
}
