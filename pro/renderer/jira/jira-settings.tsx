import { useEffect, useState } from 'react';
import { eq, useLiveQuery } from '@tanstack/react-db';
import { ChevronDown, Diamond, Loader2 } from 'lucide-react';
import { projectsCollection } from '@renderer/lib/collections';
import {
  jiraBoardsCollection,
  jiraConnectionsCollection,
  type JiraConnection,
} from '../db/collections';
import { sortProjects } from '@renderer/lib/project-order';
import { LOCAL_OWNER } from '@renderer/lib/local-user';
import { confirmDialog } from '@renderer/components/ui/confirm-dialog';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { Label } from '@renderer/components/ui/label';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu';
import { projectIconStyle } from '@renderer/lib/format';
import { cn } from '@renderer/lib/utils';

type ProjectOption = { key: string; name: string };

/**
 * Settings → Integrations → JIRA:
 * per-site connections - the API token goes to the OS keychain via
 * jira:connect, the row into jira_connections - and the PROJECTS table
 * mapping each double0 project to ONE Jira board (a connection + project-key
 * pick, written to jira_boards). A connection whose token isn't readable on
 * this machine (imported via settings transfer, keychain trouble) shows a
 * Reconnect state instead of Connected.
 */
export function JiraIntegrations() {
  const { data: connections } = useLiveQuery((q) =>
    q
      .from({ connection: jiraConnectionsCollection })
      .where(({ connection }) => eq(connection.ownerId, LOCAL_OWNER)),
  );
  const { data: boards } = useLiveQuery((q) =>
    q.from({ board: jiraBoardsCollection }).where(({ board }) => eq(board.ownerId, LOCAL_OWNER)),
  );
  const { data: projects } = useLiveQuery((q) => q.from({ project: projectsCollection }));
  const ordered = sortProjects(projects ?? []);

  const [tokenStates, setTokenStates] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (!window.api?.jira || connections.length === 0) return;
    let live = true;
    void window.api.jira.tokenStates(connections.map((c) => c.id)).then((res) => {
      if (live && res.states) setTokenStates(res.states);
    });
    return () => {
      live = false;
    };
  }, [connections]);

  // The add/reconnect form. `id` set = reconnecting that existing row.
  const [form, setForm] = useState<{ id: string | null; site: string; email: string }>({
    id: null,
    site: '',
    email: '',
  });
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connect = async (): Promise<void> => {
    if (busy || !window.api?.jira) return;
    setBusy(true);
    setError(null);
    const id = form.id ?? crypto.randomUUID();
    const res = await window.api.jira.connect(id, form.site, form.email, token);
    setBusy(false);
    if (!res.site || !res.account) {
      setError(res.error ?? 'Could not connect.');
      return;
    }
    const account = res.account;
    if (form.id) {
      jiraConnectionsCollection.update(form.id, (draft) => {
        draft.accountId = account.accountId;
        draft.displayName = account.displayName;
      });
      setTokenStates((s) => ({ ...s, [id]: true }));
    } else {
      const now = new Date();
      jiraConnectionsCollection.insert({
        id,
        site: res.site,
        email: form.email.trim(),
        accountId: account.accountId,
        displayName: account.displayName,
        ownerId: LOCAL_OWNER,
        createdAt: now,
        updatedAt: now,
      });
      setTokenStates((s) => ({ ...s, [id]: true }));
    }
    setForm({ id: null, site: '', email: '' });
    setToken('');
  };

  const disconnect = async (connection: JiraConnection): Promise<void> => {
    const mapped = boards.filter((b) => b.connectionId === connection.id).length;
    const ok = await confirmDialog({
      title: `Disconnect ${connection.site}?`,
      description:
        mapped > 0
          ? `The token is forgotten and ${String(mapped)} project board${mapped === 1 ? '' : 's'} (with their columns and buckets) go away. Jira itself is untouched.`
          : 'The token is forgotten. Jira itself is untouched.',
      confirmLabel: 'Disconnect',
      destructive: true,
    });
    if (!ok) return;
    await window.api?.jira?.disconnect(connection.id);
    // The row delete cascades boards → columns/placements; main replays it all.
    jiraConnectionsCollection.delete(connection.id);
  };

  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold tracking-[0.8px] text-foreground-subtle">
        JIRA
      </h3>
      <div className="overflow-hidden rounded-lg border border-border">
        {connections.map((connection, i) => {
          const tokenOk = tokenStates[connection.id];
          return (
            <div
              key={connection.id}
              className={cn(
                'flex items-center gap-2.5 px-3 py-2.5',
                i > 0 && 'border-t border-border',
              )}
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted">
                <Diamond className="size-3.5 text-primary" />
              </span>
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-[13px] font-semibold text-foreground">
                  {connection.site}
                </span>
                <span className="truncate font-mono text-[11px] text-foreground-muted">
                  {connection.email}
                  {connection.displayName ? ` · ${connection.displayName}` : ''} · API token
                </span>
              </div>
              {tokenOk === false ? (
                <button
                  type="button"
                  onClick={() =>
                    setForm({ id: connection.id, site: connection.site, email: connection.email })
                  }
                  className="flex items-center gap-1.5 text-xs font-medium text-warning hover:underline"
                >
                  <span className="size-1.5 rounded-full bg-warning" /> Reconnect
                </button>
              ) : (
                <span className="flex items-center gap-1.5 text-xs font-medium text-success">
                  <span className="size-1.5 rounded-full bg-success" /> Connected
                </span>
              )}
              <Button variant="outline" size="xs" onClick={() => void disconnect(connection)}>
                Disconnect
              </Button>
            </div>
          );
        })}
        <div
          className={cn(
            'flex flex-col gap-2.5 px-3 py-3',
            connections.length > 0 && 'border-t border-border',
          )}
        >
          <span className="text-[13px] font-semibold text-foreground">
            {form.id ? `Reconnect ${form.site}` : 'Add a site'}
          </span>
          <div className="flex gap-2">
            <div className="flex flex-1 flex-col gap-1">
              <Label htmlFor="jira-site">Site</Label>
              <Input
                id="jira-site"
                value={form.site}
                disabled={form.id != null}
                onChange={(e) => setForm((f) => ({ ...f, site: e.target.value }))}
                placeholder="yourteam.atlassian.net"
                className="font-mono text-xs"
              />
            </div>
            <div className="flex flex-1 flex-col gap-1">
              <Label htmlFor="jira-email">Email</Label>
              <Input
                id="jira-email"
                value={form.email}
                disabled={form.id != null}
                onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
                placeholder="emmaw@example.com"
                className="font-mono text-xs"
              />
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="jira-token">API token</Label>
            <Input
              id="jira-token"
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="••••••••••••••••••••••••"
              className="font-mono text-xs"
            />
          </div>
          {error && <p className="text-xs text-destructive">{error}</p>}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() =>
                window.open('https://id.atlassian.com/manage-profile/security/api-tokens')
              }
              className="font-mono text-[10.5px] text-foreground-subtle hover:text-foreground"
            >
              create a token at id.atlassian.com → Security → API tokens
            </button>
            <span className="flex-1" />
            {form.id && (
              <Button
                variant="ghost"
                size="xs"
                onClick={() => {
                  setForm({ id: null, site: '', email: '' });
                  setToken('');
                  setError(null);
                }}
              >
                Cancel
              </Button>
            )}
            <Button
              size="xs"
              disabled={busy || !form.site.trim() || !form.email.trim() || !token.trim()}
              onClick={() => void connect()}
            >
              {busy && <Loader2 className="size-3 animate-spin" />} Connect
            </Button>
          </div>
        </div>
      </div>

      {connections.length > 0 && (
        <div className="overflow-hidden rounded-lg border border-border">
          <div className="flex items-center gap-2.5 bg-muted px-3 py-2">
            <span className="flex-1 text-[length:calc(10.5px*var(--ui-font-scale,1))] font-semibold tracking-[0.8px] text-foreground-subtle">
              PROJECT
            </span>
            <span className="shrink-0 text-[length:calc(10.5px*var(--ui-font-scale,1))] font-semibold tracking-[0.8px] text-foreground-subtle">
              BOARD
            </span>
          </div>
          {ordered.map((project, i) => (
            <div key={project.id} className={cn(i > 0 && 'border-t border-border')}>
              <BoardPickerRow
                projectId={project.id}
                projectName={project.name}
                projectColor={project.color}
                connections={connections}
              />
            </div>
          ))}
        </div>
      )}
      <p className="text-[length:calc(11.5px*var(--ui-font-scale,1))] leading-relaxed text-foreground-muted">
        Tokens are stored in the OS keychain. Each project picks a board from a connected site - its
        tickets, transitions and session launches use that connection.
      </p>
    </section>
  );
}

function BoardPickerRow({
  projectId,
  projectName,
  projectColor,
  connections,
}: {
  projectId: string;
  projectName: string;
  projectColor: string | null;
  connections: JiraConnection[];
}) {
  const { data: boards } = useLiveQuery((q) =>
    q.from({ board: jiraBoardsCollection }).where(({ board }) => eq(board.projectId, projectId)),
  );
  const board = boards[0] ?? null;
  const connection = board ? connections.find((c) => c.id === board.connectionId) : null;
  const [options, setOptions] = useState<Map<string, ProjectOption[] | 'loading' | 'error'>>(
    new Map(),
  );

  const loadOptions = (): void => {
    if (!window.api?.jira) return;
    for (const conn of connections) {
      if (options.has(conn.id)) continue;
      setOptions((m) => new Map(m).set(conn.id, 'loading'));
      void window.api.jira
        .projects({ connectionId: conn.id, site: conn.site, email: conn.email })
        .then((res) => {
          setOptions((m) => new Map(m).set(conn.id, res.projects ?? 'error'));
        });
    }
  };

  const pick = (connectionId: string, option: ProjectOption): void => {
    if (board) {
      jiraBoardsCollection.update(board.id, (draft) => {
        draft.connectionId = connectionId;
        draft.projectKey = option.key;
        draft.name = option.name;
      });
      return;
    }
    const now = new Date();
    jiraBoardsCollection.insert({
      id: crypto.randomUUID(),
      projectId,
      connectionId,
      projectKey: option.key,
      name: option.name,
      ownerId: LOCAL_OWNER,
      createdAt: now,
      updatedAt: now,
    });
  };

  const unmap = async (): Promise<void> => {
    if (!board) return;
    const ok = await confirmDialog({
      title: `Remove the board from “${projectName}”?`,
      description: 'Its columns and buckets go away. Jira itself is untouched.',
      confirmLabel: 'Remove board',
      destructive: true,
    });
    if (ok) jiraBoardsCollection.delete(board.id);
  };

  return (
    <div className="flex items-center gap-2.5 px-3 py-2">
      <span
        className="flex size-[18px] shrink-0 items-center justify-center rounded-[5px] font-mono text-[9px] font-bold"
        style={projectIconStyle(projectColor)}
      >
        {projectName.slice(0, 2).toUpperCase()}
      </span>
      <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
        {projectName}
      </span>
      <DropdownMenu onOpenChange={(open) => open && loadOptions()}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={cn(
              'flex items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-[11.5px] font-medium transition-colors',
              board
                ? 'border-border-strong text-foreground hover:bg-accent'
                : 'border-border text-foreground-subtle hover:border-border-strong',
            )}
          >
            {board && <Diamond className="size-3 text-primary" />}
            {board && connection ? `${board.projectKey} · ${connection.site}` : 'Choose board'}
            <ChevronDown className="size-3 text-foreground-subtle" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="max-h-72 w-64 overflow-y-auto bg-surface-elevated"
        >
          {connections.map((conn) => {
            const opts = options.get(conn.id);
            return (
              <div key={conn.id}>
                <DropdownMenuLabel className="font-mono text-[10px] tracking-[0.5px] text-foreground-subtle uppercase">
                  {conn.site}
                </DropdownMenuLabel>
                {opts === 'loading' || opts === undefined ? (
                  <DropdownMenuItem disabled>
                    <Loader2 className="animate-spin" /> loading…
                  </DropdownMenuItem>
                ) : opts === 'error' ? (
                  <DropdownMenuItem disabled>couldn’t load projects</DropdownMenuItem>
                ) : (
                  opts.map((option) => (
                    <DropdownMenuItem
                      key={`${conn.id}:${option.key}`}
                      onSelect={() => pick(conn.id, option)}
                    >
                      <span className="font-mono text-[11px] font-semibold">{option.key}</span>
                      <span className="min-w-0 flex-1 truncate">{option.name}</span>
                    </DropdownMenuItem>
                  ))
                )}
              </div>
            );
          })}
          {board && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => setTimeout(() => void unmap(), 0)}
              >
                Remove board from this project
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
