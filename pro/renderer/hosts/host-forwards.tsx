import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, Plus, Square } from 'lucide-react';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { holderText } from './forward-holders';
import { cn } from '@renderer/lib/utils';
import type { ForwardRow } from '../../main/hosts/hosts-ipc';

const TEXT_12 = 'text-[length:calc(12px*var(--ui-font-scale,1))]';
const TEXT_11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';

/** A forward's open connections are read again this often while the list shows. */
const REFRESH_MS = 5000;

/**
 * Settings › Hosts › a host's Forwards:
 * every port of the host forwarded to this computer now,
 * who holds it and its open connections, with Open and Stop; "Forward a
 * port…" opens one by hand (a database page, a server started outside
 * double0). Nothing here binds a port by itself - every open is the user's.
 * The other computers' forwards are theirs and not listed.
 */
export function HostForwards({
  hostId,
  label,
  connected = true,
}: {
  hostId: string;
  label: string;
  /**
   * The host is connected. While it is away its forwards stay listed and
   * stoppable (their listeners wait for it, refusing connections), and
   * nothing new can be forwarded; with none, nothing shows.
   */
  connected?: boolean;
}) {
  const [rows, setRows] = useState<ForwardRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [port, setPort] = useState('');

  const load = useCallback(async () => {
    const r = await window.api?.hosts?.forwards?.(hostId);
    if (!r) return;
    if ('error' in r) setError(r.error);
    else setRows(r.forwards);
  }, [hostId]);

  useEffect(() => {
    void load();
    const off = window.api?.hosts?.onForwardsChanged?.(() => void load());
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => {
      off?.();
      clearInterval(timer);
    };
  }, [load]);

  async function stop(p: number): Promise<void> {
    setError(null);
    const r = await window.api.hosts.forwardStop(hostId, p);
    if ('error' in r) setError(r.error);
    void load();
  }

  async function forward(): Promise<void> {
    const n = Number(port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      setError('Enter a port between 1 and 65535.');
      return;
    }
    setError(null);
    const r = await window.api.hosts.forwardPort(hostId, n);
    if ('error' in r) {
      setError(r.error);
      return;
    }
    setAdding(false);
    setPort('');
    void load();
  }

  if (!connected && !rows?.length) return null;

  return (
    <div data-testid="host-forwards" className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <p className="text-[length:calc(13px*var(--ui-font-scale,1))] font-medium text-foreground">
          Forwards
        </p>
        {connected && !adding && (
          <Button variant="ghost" size="sm" onClick={() => setAdding(true)}>
            <Plus className="size-3.5" />
            Forward a port…
          </Button>
        )}
      </div>
      {!connected && (
        <p className="text-xs leading-relaxed text-foreground-subtle">
          {label} is not connected - these ports refuse connections until it is back. Stop one to
          let its local port go.
        </p>
      )}
      {rows && rows.length === 0 && (
        <p className="text-xs leading-relaxed text-foreground-subtle">
          No port of {label} is forwarded to this computer. A server a terminal prints is forwarded
          once you open it.
        </p>
      )}
      {rows?.map((f) => {
        const url = `http://127.0.0.1:${f.localPort}`;
        return (
          <div
            key={f.port}
            data-testid="host-forward"
            className="flex items-center gap-2 rounded-md border border-border px-2.5 py-1.5"
          >
            <div className="flex min-w-0 flex-1 flex-col">
              <span className={cn(TEXT_12, 'font-mono text-foreground')}>
                {label}:{f.port} → 127.0.0.1:{f.localPort}
              </span>
              <span className={cn(TEXT_11, 'truncate text-foreground-subtle')}>
                {f.holders.map(holderText).join(', ') || 'Held'}
                {' · '}
                {f.streams === 1 ? '1 connection' : `${f.streams} connections`}
              </span>
            </div>
            <Button
              variant="ghost"
              size="sm"
              aria-label={`Open ${label}:${f.port}`}
              onClick={() => window.open(url, '_blank', 'noopener')}
            >
              <ExternalLink className="size-3.5" />
              Open
            </Button>
            <Button
              variant="ghost"
              size="sm"
              aria-label={`Stop ${label}:${f.port}`}
              className="text-destructive hover:text-destructive"
              onClick={() => void stop(f.port)}
            >
              <Square className="size-3" />
              Stop
            </Button>
          </div>
        );
      })}
      {connected && adding && (
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void forward();
          }}
        >
          <span className={cn(TEXT_12, 'text-foreground-muted')}>{label}:</span>
          <Input
            aria-label={`Port on ${label}`}
            inputMode="numeric"
            value={port}
            onChange={(e) => setPort(e.target.value.replace(/[^0-9]/g, '').slice(0, 5))}
            placeholder="5432"
            className="h-7 w-24 font-mono text-xs"
            autoFocus
          />
          <Button type="submit" size="sm" disabled={!port}>
            Forward
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setAdding(false);
              setPort('');
              setError(null);
            }}
          >
            Cancel
          </Button>
        </form>
      )}
      {error && (
        <p role="alert" className="text-xs leading-relaxed text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
