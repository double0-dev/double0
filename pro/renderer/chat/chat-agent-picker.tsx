import { useEffect, useMemo, useState } from 'react';
import { Download, ExternalLink, Loader2, RefreshCw, Search } from 'lucide-react';
import { cn } from '@renderer/lib/utils';
import { CHAT_AGENTS, isPreviewAgent } from '../../main/agent-chat/agents';
import type { Catalog, CatalogAgent } from '../../main/agent-chat/registry';

/** The bundled agents as catalog entries - the list while the registry loads, and offline. */
const BUNDLED: CatalogAgent[] = CHAT_AGENTS.map((a) => ({
  id: a.id,
  name: a.name,
  version: '',
  description: '',
  website: null,
  icon: null,
  command: a.command,
  kind: 'package',
  installed: true,
}));

/** Above this many agents the picker gets a search box. */
const SEARCH_FROM = 10;

/**
 * The Chat runtime's agent catalog:
 * every agent in the ACP registry that runs on this machine, with its icon and
 * description; binary agents not on PATH get an Install button. Picking one
 * fills the dialog's agent command (`onPick`), which the user can still edit.
 */
export function ChatAgentPicker({
  selectedId,
  onPick,
  hostId = null,
  hostLabel = null,
}: {
  selectedId: string | null;
  /** `command` null = a binary agent that is not installed yet. */
  onPick: (agent: CatalogAgent, command: string | null) => void;
  /**
   * The session's host: each agent's state THERE - one
   * that cannot run there is shown disabled with the reason, a binary agent
   * installs there.
   */
  hostId?: string | null;
  hostLabel?: string | null;
}) {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [installing, setInstalling] = useState<string | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);

  const load = (refresh: boolean) => {
    const api = window.api?.chat;
    if (!api?.catalog) return;
    setLoading(true);
    void api
      .catalog(refresh, hostId)
      .then((c) => c && setCatalog(c))
      .catch(() => undefined)
      .finally(() => setLoading(false));
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- reload per host only
  useEffect(() => load(false), [hostId]);

  // A host's list is never the bundled one: nothing is known to run there
  // until the host answered.
  const agents = useMemo(
    () => (catalog?.agents ?? (hostId ? [] : BUNDLED)).filter((a) => a.kind !== 'unsupported'),
    [catalog, hostId],
  );
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? agents.filter((a) => a.name.toLowerCase().includes(q) || a.id.includes(q)) : agents;
  }, [agents, query]);
  const selected = agents.find((a) => a.id === selectedId) ?? null;

  async function install(agent: CatalogAgent) {
    setInstalling(agent.id);
    setInstallError(null);
    const res = await window.api?.chat?.install(agent.id, hostId);
    setInstalling(null);
    if (!res || 'error' in res) {
      setInstallError(res?.error ?? 'Install failed.');
      return;
    }
    setCatalog((c) =>
      c
        ? {
            ...c,
            agents: c.agents.map((a) =>
              a.id === agent.id ? { ...a, installed: true, command: res.command } : a,
            ),
          }
        : c,
    );
    onPick(agent, res.command);
  }

  return (
    <div className="flex flex-col gap-2">
      {agents.length > SEARCH_FROM && (
        <div className="flex items-center gap-2">
          <div className="flex flex-1 items-center gap-1.5 rounded-md border border-border bg-surface px-2">
            <Search className="size-3.5 text-foreground-subtle" />
            <input
              aria-label="Search agents"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search ${agents.length} agents`}
              className="h-7 flex-1 bg-transparent text-[length:calc(13px*var(--ui-font-scale,1))] outline-none placeholder:text-foreground-subtle"
            />
          </div>
          <button
            type="button"
            aria-label="Refresh the agent list"
            title={
              catalog?.fetchedAt
                ? `ACP registry, fetched ${new Date(catalog.fetchedAt).toLocaleString()}`
                : 'Refresh from the ACP registry'
            }
            onClick={() => load(true)}
            className="flex size-7 items-center justify-center rounded-md text-foreground-muted transition-colors hover:bg-muted hover:text-foreground"
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
          </button>
        </div>
      )}
      <div className="flex max-h-44 flex-wrap gap-2 overflow-y-auto">
        {shown.map((a) => {
          const isSelected = a.id === selectedId;
          return (
            <button
              key={a.id}
              type="button"
              disabled={!!a.unavailable}
              onClick={() => onPick(a, a.command)}
              aria-pressed={isSelected}
              title={a.unavailable ?? (a.description || undefined)}
              className={cn(
                'flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[length:calc(13px*var(--ui-font-scale,1))] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40',
                isSelected
                  ? 'border-primary bg-accent text-accent-foreground'
                  : 'border-border bg-surface text-foreground hover:border-border-strong',
                a.unavailable && 'cursor-not-allowed opacity-50 hover:border-border',
              )}
            >
              {a.icon && (
                // Registry icons are often single-color SVGs: a light tile
                // keeps them readable in the dark theme too.
                <img src={a.icon} alt="" className="size-4 rounded-sm bg-white p-px" />
              )}
              {a.name}
              {isPreviewAgent(a.id) && (
                <span
                  title="The vendor's chat mode is in preview and may change"
                  className="rounded-sm border border-border px-1 text-[length:calc(10px*var(--ui-font-scale,1))] font-medium uppercase tracking-wide text-foreground-muted"
                >
                  Preview
                </span>
              )}
              {!a.installed && (
                <Download aria-label="Not installed" className="size-3 opacity-60" />
              )}
            </button>
          );
        })}
        {shown.length === 0 && query && (
          <span className="text-xs text-foreground-muted">No agent matches “{query}”.</span>
        )}
        {hostId && !catalog && !query && (
          <span className="text-xs text-foreground-muted">
            Checking which agents run on {hostLabel ?? 'the server'}…
          </span>
        )}
      </div>
      {selected && (selected.description || selected.version) && (
        <div className="flex items-start gap-2 text-xs leading-relaxed text-foreground-muted">
          <span className="min-w-0 flex-1">
            {selected.description}
            {selected.version && (
              <span className="text-foreground-subtle"> · v{selected.version}</span>
            )}
          </span>
          {selected.website && (
            <a
              href={selected.website}
              target="_blank"
              rel="noreferrer"
              className="flex shrink-0 items-center gap-1 hover:text-foreground"
            >
              <ExternalLink className="size-3" /> Docs
            </a>
          )}
        </div>
      )}
      {catalog?.unavailable && (
        <p data-testid="chat-agents-unavailable" className="text-xs text-warning">
          {catalog.unavailable}
        </p>
      )}
      {selected?.unavailable && (
        <p className="text-xs text-warning">
          {selected.name}: {selected.unavailable}
        </p>
      )}
      {selected && !selected.installed && !selected.unavailable && (
        <div className="flex items-center gap-2 text-xs text-foreground-muted">
          <button
            type="button"
            disabled={installing !== null}
            onClick={() => void install(selected)}
            className="flex items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 py-1 font-medium text-foreground transition-colors hover:border-border-strong disabled:opacity-60"
          >
            {installing === selected.id ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Download className="size-3.5" />
            )}
            Install {selected.name}
            {hostId ? ` on ${hostLabel ?? 'the server'}` : ''}
          </button>
          <span>
            {hostId
              ? `Downloads the agent's build for ${hostLabel ?? 'the server'} here, checks its sha256 and unpacks it there.`
              : 'Downloads the agent from its release and checks its sha256.'}
          </span>
        </div>
      )}
      {installError && (
        <p role="alert" className="text-xs text-destructive">
          {installError}
        </p>
      )}
    </div>
  );
}
