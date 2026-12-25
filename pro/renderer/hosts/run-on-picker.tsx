import { useState } from 'react';
import { Monitor, Plus, Server } from 'lucide-react';
import { useHosts } from './hosts-store';
import { cn } from '@renderer/lib/utils';
import { AddHostDialog } from './add-host-dialog';

/**
 * Add project's "Run on: Local | build-box | Add a server…":
 * a project lives on exactly one
 * machine. The last entry opens the Add host form; once that host connects it
 * is picked here. Reused by New Session's Run on for a local project and the
 * Clone dialog's "On", which name this machine "This
 * computer" and mark a host that is away.
 */
export function RunOnPicker({
  value,
  onChange,
  label = 'Run on',
  localLabel = 'Local',
  addServer = true,
  unavailable,
}: {
  /** Null = this machine. */
  value: string | null;
  onChange: (hostId: string | null) => void;
  label?: string;
  localLabel?: string;
  /** Offer "Add a server…" (Add project); off where a host must exist already. */
  addServer?: boolean;
  /** Why a host cannot be used now (unreachable) - shown on its chip; still selectable. */
  unavailable?: (hostId: string) => string | null;
}) {
  const hosts = useHosts();
  const [adding, setAdding] = useState(false);
  const chip = (selected: boolean): string =>
    cn(
      'flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[length:calc(12px*var(--ui-font-scale,1))] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/30',
      selected
        ? 'border-primary bg-primary/10 text-foreground'
        : 'border-border text-foreground-muted hover:border-border-strong hover:text-foreground',
    );
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs font-medium leading-none text-foreground">{label}</span>
      <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1.5">
        <button
          type="button"
          role="radio"
          aria-checked={value === null}
          className={chip(value === null)}
          onClick={() => onChange(null)}
        >
          <Monitor className="size-3.5" />
          {localLabel}
        </button>
        {hosts.map((h) => {
          const why = unavailable?.(h.id) ?? null;
          return (
            <button
              key={h.id}
              type="button"
              role="radio"
              aria-checked={value === h.id}
              title={why ?? undefined}
              data-unavailable={why ? true : undefined}
              className={cn(chip(value === h.id), why && 'opacity-60')}
              onClick={() => onChange(h.id)}
            >
              <Server className="size-3.5" />
              {h.label}
            </button>
          );
        })}
        {addServer && (
          <button type="button" className={chip(false)} onClick={() => setAdding(true)}>
            <Plus className="size-3.5" />
            Add a server…
          </button>
        )}
      </div>
      {addServer && (
        <AddHostDialog
          open={adding}
          onOpenChange={setAdding}
          variant="project"
          onConnected={(hostId) => onChange(hostId)}
        />
      )}
    </div>
  );
}
