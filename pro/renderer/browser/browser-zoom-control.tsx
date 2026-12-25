import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { GripVertical, Minus, Plus } from 'lucide-react';
import {
  clampZoomSpot,
  DEFAULT_ZOOM_SPOT,
  MAX_ZOOM,
  MIN_ZOOM,
  zoomLabel,
  type ZoomSpot,
} from './zoom';
import { cn } from '@renderer/lib/utils';

// A browser tab's page zoom (- / % / +), floating over the page: bottom-right
// by default, moved by its grip. It used to sit in the toolbar, where a narrow
// pane pushed it and the controls after it out of view.

const TEXT_11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';

/** The last place a control was dragged to: new tabs open there too (window memory). */
let lastSpot: ZoomSpot = DEFAULT_ZOOM_SPOT;

export function BrowserZoomControl({
  zoom,
  stage,
  onZoom,
  onReset,
}: {
  zoom: number;
  /** The page area the control floats in (its size, for keeping it inside). */
  stage: { width: number; height: number };
  onZoom: (dir: 1 | -1) => void;
  onReset: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [spot, setSpot] = useState<ZoomSpot>(lastSpot);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [drag, setDrag] = useState<{ x: number; y: number; from: ZoomSpot } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el) setSize({ width: el.offsetWidth, height: el.offsetHeight });
  }, [zoom]);

  const shown = size.width > 0 ? clampZoomSpot(spot, stage, size) : spot;

  const move = (e: React.PointerEvent): void => {
    if (!drag) return;
    // No button held: the release went somewhere we never heard from (outside
    // the window, into the page) - end here rather than follow the pointer.
    if (e.buttons === 0) {
      setDrag(null);
      return;
    }
    const next = clampZoomSpot(
      {
        right: drag.from.right - (e.clientX - drag.x),
        bottom: drag.from.bottom - (e.clientY - drag.y),
      },
      stage,
      size,
    );
    setSpot(next);
    lastSpot = next;
  };

  // A release anywhere ends the drag. Listening only on the layer over the page
  // missed a release over the control itself (it sits above the layer) and one
  // outside the window: the control then stuck to the pointer.
  useEffect(() => {
    if (!drag) return;
    const end = (): void => setDrag(null);
    window.addEventListener('pointerup', end, true);
    window.addEventListener('pointercancel', end, true);
    window.addEventListener('blur', end);
    return () => {
      window.removeEventListener('pointerup', end, true);
      window.removeEventListener('pointercancel', end, true);
      window.removeEventListener('blur', end);
    };
  }, [drag]);

  return (
    <>
      {drag && (
        // Over the page while dragging: a pointer over the webview goes to the
        // page, and the drag would stop following it.
        <div className="absolute inset-0 z-20 cursor-grabbing" onPointerMove={move} />
      )}
      <div
        ref={ref}
        role="group"
        aria-label="Page zoom"
        className="absolute z-20 flex items-center rounded-md border border-border bg-surface-elevated p-0.5 shadow-md"
        style={{ right: shown.right, bottom: shown.bottom }}
      >
        <div
          aria-label="Move zoom controls"
          title="Drag to move"
          className={cn(
            'flex h-6 w-4 shrink-0 touch-none items-center justify-center text-foreground-subtle hover:text-foreground',
            drag ? 'cursor-grabbing' : 'cursor-grab',
          )}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            setDrag({ x: e.clientX, y: e.clientY, from: shown });
          }}
          // The grip moves the control too while the pointer is over it
          // (the layer is below the control).
          onPointerMove={move}
          onDoubleClick={() => {
            setSpot(DEFAULT_ZOOM_SPOT);
            lastSpot = DEFAULT_ZOOM_SPOT;
          }}
        >
          <GripVertical className="size-3" />
        </div>
        <ZoomButton label="Zoom out" onClick={() => onZoom(-1)} disabled={zoom <= MIN_ZOOM}>
          <Minus className="size-[13px]" />
        </ZoomButton>
        <button
          type="button"
          aria-label="Reset zoom"
          title="Reset zoom to 100%"
          disabled={zoom === 1}
          onClick={onReset}
          className={cn(
            'h-6 min-w-9 shrink-0 rounded-sm px-0.5 text-center font-mono tabular-nums transition-colors enabled:hover:bg-muted enabled:hover:text-foreground',
            zoom === 1 ? 'text-foreground-subtle' : 'text-foreground',
            TEXT_11,
          )}
        >
          {zoomLabel(zoom)}
        </button>
        <ZoomButton label="Zoom in" onClick={() => onZoom(1)} disabled={zoom >= MAX_ZOOM}>
          <Plus className="size-[13px]" />
        </ZoomButton>
      </div>
    </>
  );
}

function ZoomButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="flex size-6 shrink-0 items-center justify-center rounded-sm text-foreground-muted transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
    >
      {children}
    </button>
  );
}
