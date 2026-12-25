import { railTool } from '@renderer/lib/extension/registry';
import { JiraIntegrations } from '../jira/jira-settings';
import { useState, type ReactNode } from 'react';
import { useLiveQuery } from '@tanstack/react-db';
import { FolderGit2, KeyRound, Pencil, X, type LucideIcon } from 'lucide-react';
import { GithubIcon, GitlabIcon } from './brand-icons';
import { Button } from '@renderer/components/ui/button';
import { Checkbox } from '@renderer/components/ui/checkbox';
import { confirmDialog } from '@renderer/components/ui/confirm-dialog';
import { projectsCollection } from '@renderer/lib/collections';
import { initialsOf, projectIconStyle } from '@renderer/lib/format';
import {
  capabilityOffered,
  useIntegrationState,
  useIntegrationStates,
  useProjectScopes,
  type HostingProviderId as ProviderId,
  type IntegrationCapabilities,
  type IntegrationState,
  type IntegrationStates,
  type ProjectScope,
  type RepoScope,
} from './state';
import { THIS_COMPUTER } from '@renderer/lib/platform-copy';
import { sortProjects } from '@renderer/lib/project-order';
import { cn } from '@renderer/lib/utils';

type Busy =
  'connect' | 'disconnect' | 'generate' | 'remove' | 'wire' | 'capability' | 'identity' | null;

type ProviderUi = {
  id: ProviderId;
  label: string;
  icon: LucideIcon;
  /** The token-paste placeholder, showing the provider's token prefix. */
  placeholder: string;
  /** Pre-scoped "create a token" page. */
  tokenUrl: string;
  scopeNote: ReactNode;
  /** SSH remote shape shown in the key explainer. */
  remoteExample: string;
  /** Where keys are managed on the provider (for the remove dialog). */
  keysSettingsUrl: string;
};

const PROVIDER_UIS: ProviderUi[] = [
  {
    id: 'github',
    label: 'GitHub',
    icon: GithubIcon,
    placeholder: 'Personal access token (ghp_… or github_pat_…)',
    tokenUrl:
      'https://github.com/settings/tokens/new?scopes=repo,admin:public_key&description=double0',
    scopeNote: (
      <>
        Needs the <span className="font-mono">repo</span> and{' '}
        <span className="font-mono">admin:public_key</span> scopes (or a fine-grained token with
        Contents, Pull requests and Actions read and write, and “Git SSH keys” write - pull requests
        are created, merged and commented on from Changes).
      </>
    ),
    remoteExample: 'git@github.com:…',
    keysSettingsUrl: 'github.com/settings/keys',
  },
  {
    id: 'gitlab',
    label: 'GitLab',
    icon: GitlabIcon,
    placeholder: 'Personal access token (glpat-…)',
    tokenUrl: 'https://gitlab.com/-/user_settings/personal_access_tokens?name=double0&scopes=api',
    scopeNote: (
      <>
        Needs the <span className="font-mono">api</span> scope.
      </>
    ),
    remoteExample: 'git@gitlab.com:…',
    keysSettingsUrl: 'gitlab.com/-/user_settings/ssh_keys',
  },
];

/**
 * Settings → Integrations:
 * connect git-hosting accounts (GitHub, GitLab) with a personal
 * access token. An app-managed SSH key can be generated and
 * registered per provider, and optionally wired into ~/.ssh/config so git
 * inside agent terminals authenticates too.
 *
 * What a connection is USED FOR is per PROJECT, not per account (the table at
 * the bottom): Git (push/pull auth + commit avatars) and Pipelines (the CI tool
 * window, whose rail tab only exists in projects that ticked it). Each project
 * is matched to an account by its own `origin` remote, so a GitHub project
 * never inherits a connected GitLab account's tools. State lives in the shared
 * integrations store, kept fresh across windows by `integrations:changed`.
 */
export function IntegrationsSection() {
  if (!window.api?.integrations) {
    return (
      <p className="text-[length:calc(13px*var(--ui-font-scale,1))] text-foreground-muted">
        Integrations are available in the desktop app only.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-[18px]">
      {PROVIDER_UIS.map((ui, i) => (
        <div key={ui.id} className="contents">
          {i > 0 && <div className="h-px w-full bg-border" />}
          <ProviderIntegration ui={ui} />
        </div>
      ))}
      <div className="h-px w-full bg-border" />
      <ProjectScopes />
      <div className="h-px w-full bg-border" />
      <JiraIntegrations />
    </div>
  );
}

/** Column widths shared by the table head and every row, so the ticks line up. */
type CapColumn = { id: keyof IntegrationCapabilities; label: string; width: string };
const ALL_CAP_COLUMNS: CapColumn[] = [
  { id: 'git', label: 'GIT', width: 'w-14' },
  { id: 'pipelines', label: 'PIPELINES', width: 'w-[74px]' },
];

/**
 * The capability columns this build shows: Pipelines is a Pro tool,
 * so its tick column exists only where
 * Pro registered it. Read at render - the registry is installed after imports.
 */
function capColumns(): CapColumn[] {
  return ALL_CAP_COLUMNS.filter((c) => c.id !== 'pipelines' || railTool('pipelines') !== undefined);
}

/**
 * The PROJECTS table: one row per project, with the account its remote resolves
 * to and a tick per capability. A capability the project's host can't serve
 * (no remote, an unconnected account) renders
 * as a dash rather than a dead checkbox - which is the answer to "why is there
 * a Pipelines icon in a project that has no pipelines".
 */
function ProjectScopes() {
  const scopes = useProjectScopes();
  const states = useIntegrationStates();
  const { data: projects } = useLiveQuery((q) => q.from({ project: projectsCollection }));
  const ordered = sortProjects(projects ?? []);

  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold tracking-[0.8px] text-foreground-subtle">
        PROJECTS
      </h3>
      {ordered.length === 0 ? (
        <p className="rounded-lg border border-border bg-surface px-4 py-3 text-xs leading-relaxed text-foreground-subtle">
          No projects yet. Add one from the Projects panel and it shows up here with whatever its
          git remote points at.
        </p>
      ) : (
        <div className="overflow-hidden rounded-lg border border-border">
          <div className="flex items-center gap-2.5 bg-muted px-3 py-2">
            <span className="flex-1 text-[length:calc(10.5px*var(--ui-font-scale,1))] font-semibold tracking-[0.8px] text-foreground-subtle">
              PROJECT
            </span>
            {capColumns().map((column) => (
              <span
                key={column.id}
                className={cn(
                  'shrink-0 text-center text-[length:calc(10.5px*var(--ui-font-scale,1))] font-semibold tracking-[0.8px] text-foreground-subtle',
                  column.width,
                )}
              >
                {column.label}
              </span>
            ))}
          </div>
          {ordered.map((project, i) => (
            <div key={project.id} className={cn(i > 0 && 'border-t border-border')}>
              <ProjectRow
                project={project}
                scope={scopes.find((s) => s.projectId === project.id) ?? null}
                states={states}
              />
            </div>
          ))}
        </div>
      )}
      <p className="text-[length:calc(11.5px*var(--ui-font-scale,1))] leading-relaxed text-foreground-muted">
        Each project uses the connected account matching its git remote - and commits as its
        identity when Git is ticked.
        {railTool('pipelines') && ' Pipelines shows GitLab CI pipelines or GitHub Actions runs.'} A
        project opened on a folder of repos gets a row per repo.
      </p>
    </section>
  );
}

function ProjectRow({
  project,
  scope,
  states,
}: {
  project: { id: string; name: string; color: string | null };
  scope: ProjectScope | null;
  states: IntegrationStates | null;
}) {
  const provider = scope?.provider ?? null;
  const repos = scope?.repos ?? [];

  return (
    <>
      <div className="flex items-center gap-2.5 px-3 py-2">
        <span
          className="flex size-[18px] shrink-0 items-center justify-center rounded-[5px] font-mono text-[9px] font-bold"
          style={projectIconStyle(project.color)}
        >
          {initialsOf(project.name)}
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className={cn(
              'truncate text-[length:calc(13px*var(--ui-font-scale,1))] font-medium',
              provider || repos.length ? 'text-foreground' : 'text-foreground-muted',
            )}
          >
            {project.name}
          </span>
          <span
            title={scope?.remotePath ?? undefined}
            className={cn(
              'shrink-0 truncate text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle',
              provider && 'font-mono',
            )}
          >
            {repos.length
              ? `${repos.length} ${repos.length === 1 ? 'repository' : 'repositories'}`
              : (scope?.remoteLabel ?? 'No git remote')}
          </span>
        </span>
        {repos.length ? (
          // A folder-of-repos project ticks per repo (the rows below); the
          // parent has no remote of its own to tick.
          capColumns().map((column) => (
            <span key={column.id} className={cn('shrink-0', column.width)} />
          ))
        ) : (
          <TickCells scope={scope} scopeKey={project.id} name={project.name} states={states} />
        )}
      </div>
      {repos.map((repo) => (
        <div key={repo.path} className="flex items-center gap-2.5 py-1.5 pl-[42px] pr-3">
          <FolderGit2 className="size-3.5 shrink-0 text-foreground-muted" />
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <span
              className={cn(
                'truncate font-mono text-[length:calc(12px*var(--ui-font-scale,1))]',
                repo.provider ? 'text-foreground' : 'text-foreground-muted',
              )}
            >
              {repo.name}
            </span>
            <span
              title={repo.remotePath ?? undefined}
              className={cn(
                'shrink-0 truncate text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle',
                repo.provider && 'font-mono',
              )}
            >
              {repo.remoteLabel ?? 'No git remote'}
            </span>
          </span>
          <TickCells
            scope={repo}
            scopeKey={repo.scopeKey}
            name={`${project.name}/${repo.name}`}
            states={states}
          />
        </div>
      ))}
    </>
  );
}

/**
 * One row's capability ticks - a project's, or one child repo's of a
 * folder-of-repos project (stored under its `scopeKey`).
 */
function TickCells({
  scope,
  scopeKey,
  name,
  states,
}: {
  scope: ProjectScope | RepoScope | null;
  scopeKey: string;
  name: string;
  states: IntegrationStates | null;
}) {
  const [busy, setBusy] = useState(false);
  const provider = scope?.provider ?? null;

  function toggle(capability: keyof IntegrationCapabilities, enabled: boolean): void {
    if (!provider || busy) return;
    setBusy(true);
    void window.api.integrations
      .setProjectCapability(provider, scopeKey, capability, enabled)
      .finally(() => setBusy(false));
  }

  return (
    <>
      {capColumns().map((column) => {
        // A tick is only offered where it can do something (same rule the rail
        // gate uses): supported host, connected account, shipped capability.
        const live = capabilityOffered(states, scope, column.id);
        return (
          <span
            key={column.id}
            className={cn('flex shrink-0 items-center justify-center', column.width)}
          >
            {live ? (
              <Checkbox
                checked={scope?.capabilities[column.id] ?? true}
                disabled={busy}
                onCheckedChange={(enabled) => toggle(column.id, enabled === true)}
                aria-label={`${column.label} for ${name}`}
              />
            ) : (
              <span
                aria-hidden
                className="text-[length:calc(12px*var(--ui-font-scale,1))] font-medium text-foreground-subtle"
              >
                -
              </span>
            )}
          </span>
        );
      })}
    </>
  );
}

function ProviderIntegration({ ui }: { ui: ProviderUi }) {
  const api = window.api.integrations;
  // The shared store is the single source of truth; every mutation below is
  // reflected here via main's `integrations:changed` broadcast.
  const state = useIntegrationState(ui.id);
  const [token, setToken] = useState('');
  const [wireOnGenerate, setWireOnGenerate] = useState(true);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);

  /** Run one integration call: gate on busy, surface error/warning. */
  function run(
    kind: Exclude<Busy, null>,
    call: () => Promise<{ state?: IntegrationState; warning?: string; error?: string }>,
  ): void {
    if (busy) return;
    setBusy(kind);
    setError(null);
    setWarning(null);
    void call()
      .then((r) => {
        if (r.error) setError(r.error);
        if (r.warning) setWarning(r.warning);
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Something went wrong.'))
      .finally(() => setBusy(null));
  }

  function connect(): void {
    const trimmed = token.trim();
    if (!trimmed) return;
    run('connect', async () => {
      const r = await api.connect(ui.id, trimmed);
      if (r.state?.connected) setToken('');
      return r;
    });
  }

  async function disconnect(): Promise<void> {
    const ok = await confirmDialog({
      title: `Disconnect ${ui.label}?`,
      description: state?.sshKey
        ? `The token is removed, and the app-managed SSH key is deleted from your ${ui.label} account, ${THIS_COMPUTER}, and ~/.ssh/config.`
        : `The stored token is removed. Pushes from the app will need SSH or another credential again.`,
      confirmLabel: 'Disconnect',
      destructive: true,
    });
    if (ok) run('disconnect', () => api.disconnect(ui.id));
  }

  async function removeKey(): Promise<void> {
    const ok = await confirmDialog({
      title: 'Remove and delete the SSH key?',
      description: `The key is deleted from your ${ui.label} account (${ui.keysSettingsUrl}) and ${THIS_COMPUTER}, and its ~/.ssh/config entry is removed. Git operations fall back to the connected token (HTTPS) or your own SSH setup.`,
      confirmLabel: 'Remove and Delete',
      destructive: true,
    });
    if (ok) run('remove', () => api.removeKey(ui.id));
  }

  const Icon = ui.icon;

  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold tracking-[0.8px] text-foreground-subtle">
        {ui.label.toUpperCase()}
      </h3>

      {(error || warning) && (
        <div
          className={cn(
            'flex items-start gap-2 rounded-md border px-3 py-2',
            error ? 'border-destructive/30 bg-destructive/10' : 'border-warning/30 bg-warning/10',
          )}
        >
          <p
            className={cn(
              'min-w-0 flex-1 break-words text-xs leading-relaxed',
              error ? 'text-destructive' : 'text-warning',
            )}
          >
            {error ?? warning}
          </p>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => {
              setError(null);
              setWarning(null);
            }}
            className="mt-0.5 shrink-0 text-foreground-muted hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}

      {state?.connected ? (
        <>
          <ConnectedCard
            state={state}
            busy={busy}
            onDisconnect={() => void disconnect()}
            onSaveIdentity={(email) => run('identity', () => api.setIdentity(ui.id, email))}
          />
          {state.sshKey ? (
            <div className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4">
              <div className="flex items-start gap-3">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-md border border-border bg-muted">
                  <KeyRound className="size-4 text-foreground-muted" />
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <p className="text-[length:calc(13px*var(--ui-font-scale,1))] font-medium text-foreground">
                    {state.sshKey.title}
                    <span className="ml-2 text-[length:calc(11px*var(--ui-font-scale,1))] font-normal text-foreground-subtle">
                      added {new Date(state.sshKey.createdAt).toLocaleDateString()}
                    </span>
                  </p>
                  <p className="break-all font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
                    {state.sshKey.fingerprint}
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy != null}
                  onClick={() => void removeKey()}
                  className="shrink-0 border-destructive/40 text-[length:calc(13px*var(--ui-font-scale,1))] text-destructive hover:bg-destructive/10 hover:text-destructive"
                >
                  {busy === 'remove' ? 'Removing…' : 'Remove and Delete'}
                </Button>
              </div>
              <div className="h-px w-full bg-border" />
              <label className="flex cursor-pointer items-start gap-2.5">
                <Checkbox
                  checked={state.sshKey.wired}
                  onCheckedChange={(enabled) =>
                    run('wire', () => api.setTerminalWiring(ui.id, enabled))
                  }
                  disabled={busy != null}
                  className="mt-0.5"
                />
                <span className="flex min-w-0 flex-col gap-px">
                  <span className="text-[length:calc(13px*var(--ui-font-scale,1))] font-medium text-foreground">
                    Use this key for git in terminals
                  </span>
                  <span className="text-xs leading-relaxed text-foreground-subtle">
                    Keeps a <span className="font-mono">Host {ui.id}.com</span> entry in
                    ~/.ssh/config so agents running git in your sessions authenticate too. Other
                    hosts keep your existing SSH setup.
                  </span>
                </span>
              </label>
            </div>
          ) : (
            <div className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4">
              <p className="text-xs leading-relaxed text-foreground-subtle">
                Generate an <span className="font-mono">ed25519</span> key on {THIS_COMPUTER} and
                register it on your {ui.label} account - SSH remotes (
                <span className="font-mono">{ui.remoteExample}</span>) then work without your
                personal keys.
              </p>
              <label className="flex cursor-pointer items-start gap-2.5">
                <Checkbox
                  checked={wireOnGenerate}
                  onCheckedChange={setWireOnGenerate}
                  disabled={busy != null}
                  className="mt-0.5"
                />
                <span className="flex min-w-0 flex-col gap-px">
                  <span className="text-[length:calc(13px*var(--ui-font-scale,1))] font-medium text-foreground">
                    Also use it for git in terminals
                  </span>
                  <span className="text-xs leading-relaxed text-foreground-subtle">
                    Adds a managed <span className="font-mono">Host {ui.id}.com</span> entry to
                    ~/.ssh/config (you can toggle this any time).
                  </span>
                </span>
              </label>
              <div>
                <Button
                  size="sm"
                  disabled={busy != null}
                  onClick={() => run('generate', () => api.generateKey(ui.id, wireOnGenerate))}
                  className="text-[length:calc(13px*var(--ui-font-scale,1))]"
                >
                  {busy === 'generate' ? 'Generating…' : `Generate key & add to ${ui.label}`}
                </Button>
              </div>
            </div>
          )}
        </>
      ) : (
        <div className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4">
          <div className="flex items-center gap-3">
            <span className="flex size-9 items-center justify-center rounded-md border border-border bg-muted">
              <Icon className="size-[18px] text-foreground" />
            </span>
            <div className="flex min-w-0 flex-col gap-px">
              <p className="text-[length:calc(13px*var(--ui-font-scale,1))] font-medium text-foreground">
                {state?.tokenUnreadable ? 'Reconnect your account' : 'Connect your account'}
              </p>
              <p className="text-xs leading-relaxed text-foreground-subtle">
                Push, pull and fetch from the Changes panel authenticate with your token - and it
                can register an SSH key for you.
              </p>
            </div>
          </div>
          {state?.tokenUnreadable && (
            <p className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs leading-relaxed text-warning">
              A saved {ui.label} token exists, but the system keychain can no longer decrypt it (its
              Safe Storage entry changed - this happens after an Electron reinstall). Paste the
              token again to reconnect.
            </p>
          )}
          <div className="flex items-center gap-2">
            <input
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') connect();
              }}
              placeholder={ui.placeholder}
              spellCheck={false}
              autoComplete="off"
              className="h-8 min-w-0 flex-1 rounded-md border border-border bg-input px-2.5 font-mono text-xs text-foreground outline-none transition-colors placeholder:text-foreground-muted focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
            />
            <Button
              size="sm"
              disabled={!token.trim() || busy != null}
              onClick={connect}
              className="text-[length:calc(13px*var(--ui-font-scale,1))]"
            >
              {busy === 'connect' ? 'Connecting…' : 'Connect'}
            </Button>
          </div>
          <p className="text-[length:calc(11px*var(--ui-font-scale,1))] leading-relaxed text-foreground-subtle">
            {ui.scopeNote}{' '}
            <button
              type="button"
              onClick={() => window.open(ui.tokenUrl)}
              className="font-medium text-primary hover:underline"
            >
              Create one on {ui.label} →
            </button>
          </p>
        </div>
      )}
    </section>
  );
}

function ConnectedCard({
  state,
  busy,
  onDisconnect,
  onSaveIdentity,
}: {
  state: IntegrationState;
  busy: Busy;
  onDisconnect: () => void;
  onSaveIdentity: (email: string) => void;
}) {
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [editingIdentity, setEditingIdentity] = useState(false);
  const [identityDraft, setIdentityDraft] = useState('');
  const initials = (state.name ?? state.login ?? '?').slice(0, 2).toUpperCase();

  function saveIdentity(): void {
    const email = identityDraft.trim();
    setEditingIdentity(false);
    if (email && email !== state.identity?.email) onSaveIdentity(email);
  }

  return (
    <div className="flex items-center gap-3 rounded-lg border border-border bg-surface p-4">
      {state.avatarUrl && !avatarFailed ? (
        <img
          src={state.avatarUrl}
          alt=""
          onError={() => setAvatarFailed(true)}
          className="size-9 shrink-0 rounded-md border border-border object-cover"
        />
      ) : (
        <span className="flex size-9 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-xs font-bold text-foreground">
          {initials}
        </span>
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-px">
        <p className="truncate text-[length:calc(13px*var(--ui-font-scale,1))] font-medium text-foreground">
          {state.name ?? state.login}
        </p>
        <p className="truncate font-mono text-xs text-foreground-muted">{state.login}</p>
        {editingIdentity ? (
          <input
            autoFocus
            defaultValue={state.identity?.email ?? ''}
            placeholder="commit email"
            aria-label="Commit email"
            onChange={(e) => setIdentityDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') saveIdentity();
              if (e.key === 'Escape') setEditingIdentity(false);
            }}
            onBlur={() => setEditingIdentity(false)}
            className="mt-0.5 w-56 max-w-full rounded border border-border bg-input px-1.5 py-0.5 font-mono text-[11px] text-foreground outline-none focus:border-ring"
          />
        ) : (
          <button
            type="button"
            disabled={busy != null}
            onClick={() => {
              setIdentityDraft(state.identity?.email ?? '');
              setEditingIdentity(true);
            }}
            title="Commits in Git-ticked projects are authored with this identity (kept in each project's local git config)."
            className="group flex min-w-0 items-center gap-1 self-start font-mono text-[11px] text-foreground-subtle hover:text-foreground-muted"
          >
            <span className="truncate">
              {state.identity ? `commits as ${state.identity.email}` : 'set commit email'}
            </span>
            <Pencil className="size-2.5 shrink-0 opacity-0 transition-opacity group-hover:opacity-100" />
          </button>
        )}
      </div>
      <span className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-success">
        <span className="size-1.5 rounded-full bg-success" />
        Connected
      </span>
      <Button
        variant="outline"
        size="sm"
        disabled={busy != null}
        onClick={onDisconnect}
        className="shrink-0 border-destructive/40 text-[length:calc(13px*var(--ui-font-scale,1))] text-destructive hover:bg-destructive/10 hover:text-destructive"
      >
        {busy === 'disconnect' ? 'Disconnecting…' : 'Disconnect'}
      </Button>
    </div>
  );
}
