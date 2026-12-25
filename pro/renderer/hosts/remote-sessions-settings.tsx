import { useState } from 'react';
import { Button } from '@renderer/components/ui/button';
import { agentSessionsCollection, projectsCollection } from '@renderer/lib/collections';
import { LOCAL_OWNER } from '@renderer/lib/local-user';
import { importedSessionRow, planRemoteSessions, type ImportPlan } from './remote-sessions';

/**
 * Settings › Hosts › a host's "Sessions running there": the sessions another computer started on
 * this host, openable here with the same id - their tabs attach to the
 * terminals already running there.
 */
export function RemoteSessions({ hostId, label }: { hostId: string; label: string }) {
  const [plans, setPlans] = useState<ImportPlan[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function look(): Promise<void> {
    const res = await window.api?.hosts?.sessions?.(hostId);
    if (!res || 'error' in res) {
      setError(res?.error ?? `Could not read the sessions on ${label}`);
      return;
    }
    setError(null);
    setPlans(
      planRemoteSessions(res.sessions, {
        hostId,
        projects: projectsCollection.toArray,
        localSessionIds: new Set(agentSessionsCollection.toArray.map((s) => s.id)),
      }),
    );
  }

  function open(plan: Extract<ImportPlan, { kind: 'open' }>): void {
    // A row the collection refuses throws here, synchronously - said, never
    // a click that does nothing (CLAUDE.md › Data).
    try {
      const tx = agentSessionsCollection.insert(importedSessionRow(plan, LOCAL_OWNER));
      void Promise.resolve(tx?.when('settled')).catch(() =>
        setError(`Could not open ${plan.manifest.label} here`),
      );
    } catch (err) {
      setError(
        `Could not open ${plan.manifest.label} here: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    setPlans((list) =>
      (list ?? []).map((p) =>
        p.manifest.id === plan.manifest.id ? { kind: 'here', manifest: p.manifest } : p,
      ),
    );
    window.location.assign(`#/sessions/${plan.manifest.id}`);
  }

  const others = plans?.filter((p) => p.kind !== 'here') ?? null;
  return (
    <div className="flex flex-col gap-2" data-testid="remote-sessions">
      <div className="flex items-center gap-2">
        <p className="flex-1 text-xs leading-relaxed text-foreground-subtle">
          {others === null
            ? `Sessions another computer started on ${label} can be opened here too.`
            : others.length === 0
              ? `No other sessions run on ${label}.`
              : `Running on ${label}, not on this computer:`}
        </p>
        <Button variant="outline" size="sm" onClick={() => void look()}>
          {plans === null ? 'Show sessions' : 'Check again'}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-xs leading-relaxed text-destructive">
          {error}
        </p>
      )}
      {others?.map((plan) => (
        <div key={plan.manifest.id} className="flex items-center gap-2">
          <p className="min-w-0 flex-1 truncate text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground">
            {plan.manifest.label}
          </p>
          {plan.kind === 'open' ? (
            <Button variant="ghost" size="sm" onClick={() => open(plan)}>
              Open here
            </Button>
          ) : plan.kind === 'refused' ? (
            <p className="truncate text-xs text-foreground-subtle">
              Its folders leave its project - not opened
            </p>
          ) : (
            <p className="truncate text-xs text-foreground-subtle">
              Add a project for {plan.folder ?? 'its folder'} on {label} first
            </p>
          )}
        </div>
      ))}
    </div>
  );
}
