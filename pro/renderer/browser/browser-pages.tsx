import { CircleX, Unplug } from 'lucide-react';
import { addressParts } from '@renderer/lib/url';
import { useRecentUrls } from './recent';
import type { SessionServer } from './servers';
import { cn } from '@renderer/lib/utils';
import type { ConsoleLine } from './element-prompt';

// What a browser tab shows instead of a page: the new-tab page (its session's
// dev servers and recent URLs) and "can't reach",
// plus the console popover.

const TEXT_10 = 'text-[length:calc(10px*var(--ui-font-scale,1))]';
const TEXT_11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';
const TEXT_12 = 'text-[length:calc(12px*var(--ui-font-scale,1))]';
const TEXT_13 = 'text-[length:calc(13px*var(--ui-font-scale,1))]';

function commandOf(ptyId: string): string {
  if (ptyId.startsWith('commands:')) return 'command';
  if (ptyId.startsWith('conversation:')) return 'agent terminal';
  return 'terminal';
}

export function NewTabPage({
  servers,
  onOpen,
}: {
  servers: readonly SessionServer[];
  onOpen: (url: string) => void;
}) {
  const recent = useRecentUrls();
  return (
    <div className="flex size-full justify-center overflow-auto bg-background p-8">
      <div className="flex w-full max-w-[420px] flex-col gap-3">
        <span className={cn('font-semibold text-foreground', TEXT_13)}>New tab</span>
        <span className={cn('font-medium uppercase tracking-wide text-foreground-subtle', TEXT_10)}>
          Dev servers in this session
        </span>
        {servers.length === 0 ? (
          <span className={cn('text-foreground-muted', TEXT_12)}>
            None yet. Start one in a terminal (pnpm dev) and its address shows up here.
          </span>
        ) : (
          servers.map((s) => (
            <button
              key={s.url}
              type="button"
              onClick={() => onOpen(s.url)}
              className="flex items-center gap-2 rounded-sm px-2 py-1.5 text-left transition-colors hover:bg-muted"
            >
              <span className="size-1.5 shrink-0 rounded-full bg-success" />
              <span className={cn('font-mono text-foreground', TEXT_12)}>
                {addressParts(s.url).origin}
                <span className="text-foreground-subtle">{addressParts(s.url).path}</span>
              </span>
              <span className={cn('text-foreground-subtle', TEXT_11)}>{commandOf(s.ptyId)}</span>
            </button>
          ))
        )}
        {recent.length > 0 && (
          <>
            <span
              className={cn(
                'mt-3 font-medium uppercase tracking-wide text-foreground-subtle',
                TEXT_10,
              )}
            >
              Recent
            </span>
            {recent.map((url) => (
              <button
                key={url}
                type="button"
                onClick={() => onOpen(url)}
                className={cn(
                  'truncate rounded-sm px-2 py-1 text-left font-mono text-foreground-muted transition-colors hover:bg-muted hover:text-foreground',
                  TEXT_12,
                )}
              >
                {url.replace(/^https?:\/\//, '')}
              </button>
            ))}
          </>
        )}
      </div>
    </div>
  );
}

export function LoadFailedPage({
  url,
  description,
  onRetry,
  onOpenTerminal,
}: {
  url: string;
  description: string;
  onRetry: () => void;
  onOpenTerminal: () => void;
}) {
  const host = addressParts(url).origin || url;
  return (
    <div className="flex size-full items-center justify-center bg-background p-8">
      <div className="flex max-w-[380px] flex-col gap-2 rounded-md border border-border bg-surface p-4">
        <Unplug className="size-[18px] text-foreground-muted" />
        <span
          className={cn('font-semibold text-foreground', TEXT_12)}
        >{`Can't reach ${host}`}</span>
        <span className={cn('leading-normal text-foreground-muted', TEXT_12)}>
          Is the dev server running? Start it in a terminal and its address comes up here.
        </span>
        <span className={cn('font-mono text-foreground-subtle', TEXT_10)}>{description}</span>
        <div className="flex gap-2 pt-1">
          <button
            type="button"
            onClick={onRetry}
            className={cn(
              'rounded-sm bg-primary px-2.5 py-1 font-medium text-primary-foreground hover:opacity-90',
              TEXT_12,
            )}
          >
            Retry
          </button>
          <button
            type="button"
            onClick={onOpenTerminal}
            className={cn(
              'rounded-sm border border-border-strong px-2.5 py-1 font-medium text-foreground hover:bg-muted',
              TEXT_12,
            )}
          >
            Open terminal
          </button>
        </div>
      </div>
    </div>
  );
}

export function ConsolePopover({
  lines,
  onSend,
  onClear,
  onClose,
}: {
  lines: readonly ConsoleLine[];
  onSend: () => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const errors = lines.filter((l) => l.level === 'error');
  return (
    <div
      className="pointer-events-auto absolute top-11 right-2 z-30 flex max-h-[60%] w-[min(380px,calc(100%-16px))] flex-col gap-2 overflow-hidden rounded-md border border-border bg-surface-elevated p-3 shadow-lg"
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
    >
      <div className="flex items-center">
        <span className={cn('flex-1 font-semibold text-foreground', TEXT_12)}>
          {errors.length} error{errors.length === 1 ? '' : 's'} since load
        </span>
        <button
          type="button"
          onClick={onClear}
          className={cn('px-1 text-foreground-subtle hover:text-foreground', TEXT_11)}
        >
          Clear
        </button>
      </div>
      <div className="flex min-h-0 flex-col overflow-auto">
        {errors.map((l, i) => (
          <div key={i} className="flex flex-col gap-0.5 border-b border-border py-1.5">
            <div className="flex items-start gap-1.5">
              <CircleX className="mt-[2px] size-3 shrink-0 text-destructive" />
              <span className={cn('font-mono break-all text-foreground', TEXT_11)}>
                {l.message}
              </span>
            </div>
            {l.source && (
              <span className={cn('truncate pl-[18px] font-mono text-foreground-subtle', TEXT_10)}>
                {l.source.replace(/^https?:\/\/[^/]+\//, '') || l.source}
                {l.line ? `:${l.line}` : ''}
              </span>
            )}
          </div>
        ))}
      </div>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={onSend}
          disabled={errors.length === 0}
          className={cn(
            'rounded-sm bg-primary px-2.5 py-1 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-40',
            TEXT_12,
          )}
        >
          Send errors to agent
        </button>
      </div>
    </div>
  );
}
