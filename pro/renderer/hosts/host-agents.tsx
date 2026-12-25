import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, TerminalSquare } from 'lucide-react';
import { Button } from '@renderer/components/ui/button';
import { onAgentSignInDone, requestAgentSignIn } from './agent-sign-in-request';
import { cn } from '@renderer/lib/utils';
import type { AgentAuth, AgentAuthRow } from '../../main/hosts/agent-sign-in';

const TEXT_12 = 'text-[length:calc(12px*var(--ui-font-scale,1))]';
const TEXT_11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';

/**
 * Settings › Hosts › a host's Agents:
 * whether each agent CLI double0 knows is signed in on the host - read there,
 * for the CLI's default account folder - with Sign in (its own login, in a
 * terminal on the host). Only installed CLIs are listed; installing goes
 * through "Open a terminal…", whose buttons run the vendors' installers.
 */
export function HostAgents({ hostId, label }: { hostId: string; label: string }) {
  const [rows, setRows] = useState<AgentAuthRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const r = await window.api?.hosts?.agentAuth?.(hostId);
    setLoading(false);
    if (!r) return;
    if ('error' in r) {
      setError(r.error);
      return;
    }
    setError(null);
    setRows(r.agents);
  }, [hostId]);

  useEffect(() => {
    void load();
    return onAgentSignInDone((id) => {
      if (id === hostId) void load();
    });
  }, [hostId, load]);

  return (
    <div data-testid="host-agents" className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <p className="text-[length:calc(13px*var(--ui-font-scale,1))] font-medium text-foreground">
          Agents
        </p>
        <div className="flex gap-1">
          <Button
            variant="ghost"
            size="sm"
            aria-label={`Check the agents on ${label} again`}
            disabled={loading}
            onClick={() => void load()}
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
          </Button>
          <Button variant="ghost" size="sm" onClick={() => requestAgentSignIn(hostId, 'shell')}>
            <TerminalSquare className="size-3.5" />
            Open a terminal…
          </Button>
        </div>
      </div>
      {error && <p className="text-xs leading-relaxed text-foreground-subtle">{error}</p>}
      {rows === null && !error && (
        <p className="text-xs leading-relaxed text-foreground-subtle">Checking {label}…</p>
      )}
      {rows
        ?.filter((r) => r.auth.state !== 'missing')
        .map((r) => (
          <div
            key={r.id}
            data-testid="host-agent"
            className="flex items-center gap-2 rounded-md border border-border px-2.5 py-1.5"
          >
            <div className="flex min-w-0 flex-1 flex-col">
              <span className={cn(TEXT_12, 'text-foreground')}>{r.label}</span>
              <span className={cn(TEXT_11, 'truncate text-foreground-subtle')}>
                {stateText(r.auth)}
                {r.account ? ` · ${r.account}` : ''}
              </span>
            </div>
            <Button
              variant={r.auth.state === 'signed-out' ? 'outline' : 'ghost'}
              size="sm"
              onClick={() => requestAgentSignIn(hostId, r.id)}
            >
              {r.auth.state === 'signed-in' ? 'Sign in again' : 'Sign in'}
            </Button>
          </div>
        ))}
      {rows && rows.every((r) => r.auth.state === 'missing') && (
        <p className="text-xs leading-relaxed text-foreground-subtle">
          No agent CLI is installed on {label}. Open a terminal to install one.
        </p>
      )}
    </div>
  );
}

function stateText(auth: AgentAuth): string {
  switch (auth.state) {
    case 'signed-in':
      return auth.detail ? `Signed in - ${auth.detail}` : 'Signed in';
    case 'signed-out':
      return 'Not signed in';
    case 'unknown':
      return 'Sign-in state unknown';
    case 'missing':
      return 'Not installed';
  }
}
