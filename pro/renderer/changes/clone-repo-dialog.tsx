import { useEffect, useMemo, useRef, useState } from 'react';
import { FolderOpen, Loader2, Lock, RefreshCw, Search } from 'lucide-react';
import { GithubIcon, GitlabIcon } from '../integrations/brand-icons';
import { Button } from '@renderer/components/ui/button';
import { Checkbox } from '@renderer/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog';
import {
  cloneProgressText,
  filterRepoGroups,
  type CloneProgress,
  type HostedRepo,
  type RepoGroup,
} from './clone-repo';
import type { HostingProviderId } from '../integrations/state';
import { features } from '../hosts/features';
import { useHostStatuses } from '@renderer/lib/hosts/host-status';
import { useHosts } from '../hosts/hosts-store';
import { RunOnPicker } from '../hosts/run-on-picker';
import { RemoteFolderPicker } from '../hosts/remote-folder-picker';
import { cn } from '@renderer/lib/utils';

const FIELD_CLASS =
  'w-full rounded-md border border-border bg-input px-2.5 text-foreground outline-none transition-colors placeholder:text-foreground-muted focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30';

const LABELS: Record<HostingProviderId, string> = { github: 'GitHub', gitlab: 'GitLab' };
const ICONS = { github: GithubIcon, gitlab: GitlabIcon } as const;

type FolderState = 'missing' | 'empty' | 'not-empty' | 'file';
type TargetCheck =
  | { kind: 'ok'; target: string; state: FolderState; parentState: FolderState }
  | { kind: 'invalid' }
  | null;

type ListState = {
  provider: HostingProviderId;
  loading: boolean;
  groups: RepoGroup[] | null;
  truncated: boolean;
  error: string | null;
};

/**
 * Clone a repository from a connected account:
 * the account's repos grouped by owner with a search, where the clone goes
 * (`<folder>/<repo>`, or straight into the folder while it is empty) and the
 * clone itself. Main builds the URL and the final path; the dialog only ever
 * names the provider, the repo and the folder. `onCloned` gets the checkout's
 * path as main made it, and the machine it is on.
 *
 * "On: This computer | build-box": with a host the
 * clone runs THERE over its own credentials (SSH by default, its keys or the
 * forwarded agent; HTTPS through its credential helper), the folder is read
 * and browsed on the host, and the account's token never leaves this
 * computer - it only lists the repositories.
 */
export function CloneRepoDialog({
  open,
  onOpenChange,
  providers,
  defaultFolder,
  defaultHostId = null,
  onCloned,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The connected providers, in tab order. */
  providers: HostingProviderId[];
  /** Where the folder field starts: the folder Changes reads. */
  defaultFolder: string;
  /** The machine `defaultFolder` is on (the project's host); null = this computer. */
  defaultHostId?: string | null;
  onCloned: (path: string, hostId: string | null) => void;
}) {
  const hosts = useHosts();
  const statuses = useHostStatuses();
  const [onHost, setOnHost] = useState<string | null>(defaultHostId);
  const [pickingRemote, setPickingRemote] = useState(false);
  const [transport, setTransport] = useState<'ssh' | 'https'>('ssh');
  const hostLabel = hosts.find((h) => h.id === onHost)?.label ?? 'the server';
  const hostDown = !!onHost && statuses[onHost]?.state !== 'connected';
  const offerHosts = features.remoteSessions && (hosts.length > 0 || defaultHostId !== null);
  const [provider, setProvider] = useState<HostingProviderId>(providers[0] ?? 'github');
  const [list, setList] = useState<ListState | null>(null);
  const [listTick, setListTick] = useState(0);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<HostedRepo | null>(null);
  const [folder, setFolder] = useState(defaultFolder);
  const [intoFolder, setIntoFolder] = useState(false);
  const [check, setCheck] = useState<TargetCheck>(null);
  const [cloning, setCloning] = useState<string | null>(null);
  const [cloneError, setCloneError] = useState<string | null>(null);
  const [progress, setProgress] = useState<CloneProgress | null>(null);
  // "Straight into the folder" defaults on once per open, when the folder
  // first checked is empty (a fresh project) - never against a later choice.
  const intoDefaulted = useRef(false);

  // Each open starts over on the view's folder.
  useEffect(() => {
    if (!open) return;
    setFolder(defaultFolder);
    setOnHost(defaultHostId);
    setPickingRemote(false);
    setTransport('ssh');
    setQuery('');
    setSelected(null);
    setIntoFolder(false);
    setCloneError(null);
    intoDefaulted.current = false;
  }, [open, defaultFolder, defaultHostId]);

  /** A folder is one machine's: switching machines starts from that machine's default. */
  function changeMachine(next: string | null): void {
    if (next === onHost) return;
    setOnHost(next);
    setPickingRemote(false);
    setCheck(null);
    intoDefaulted.current = false;
    if (next === defaultHostId) setFolder(defaultFolder);
    else if (next) {
      const home = statuses[next]?.facts?.home;
      setFolder(home ? `${home.replace(/\/+$/, '')}/src` : '');
    } else setFolder('');
  }

  // Main pushes where the running clone is; only this clone's reports count.
  useEffect(() => {
    if (!cloning) return;
    return window.api.hostingRepos.onCloneProgress((id, next) => {
      if (id === cloning) setProgress(next);
    });
  }, [cloning]);

  // A provider that is no longer connected falls back to one that is.
  useEffect(() => {
    if (!providers.includes(provider) && providers[0]) setProvider(providers[0]);
  }, [providers, provider]);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setList((prev) => ({
      provider,
      loading: true,
      groups: prev?.provider === provider ? prev.groups : null,
      truncated: prev?.provider === provider ? prev.truncated : false,
      error: null,
    }));
    void window.api.hostingRepos
      .list(provider, { fresh: listTick > 0 })
      .then((r) => {
        if (!live) return;
        setList({
          provider,
          loading: false,
          groups: r.groups ?? null,
          truncated: r.truncated === true,
          error: r.error ?? null,
        });
      })
      .catch(() => {
        if (live) {
          setList({
            provider,
            loading: false,
            groups: null,
            truncated: false,
            error: 'Could not load the repositories.',
          });
        }
      });
    return () => {
      live = false;
    };
  }, [open, provider, listTick]);

  // Where the clone would land, asked of main as the folder or pick changes.
  useEffect(() => {
    if (!open) return;
    let live = true;
    const parent = folder.trim();
    const into = intoFolder || !selected;
    const timer = setTimeout(() => {
      void window.api.hostingRepos
        .target(parent, into ? null : selected!.folderName, into, onHost)
        .then((r) => {
          if (!live) return;
          if (!r.target || !r.state || !r.parentState) {
            setCheck({ kind: 'invalid' });
            return;
          }
          setCheck({ kind: 'ok', target: r.target, state: r.state, parentState: r.parentState });
          if (!intoDefaulted.current) {
            intoDefaulted.current = true;
            if (r.parentState === 'empty') setIntoFolder(true);
          }
        });
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [open, folder, selected, intoFolder, onHost]);

  // The "straight into" choice only stands while the folder is empty.
  const canInto = check?.kind === 'ok' && check.parentState === 'empty';
  useEffect(() => {
    if (check?.kind === 'ok' && check.parentState !== 'empty' && intoFolder) setIntoFolder(false);
  }, [check, intoFolder]);

  const visible = useMemo(
    () => (list?.provider === provider && list.groups ? filterRepoGroups(list.groups, query) : []),
    [list, provider, query],
  );

  const blocked = hostDown
    ? `${hostLabel} is unreachable - connect it in Settings › Hosts.`
    : check?.kind === 'invalid'
      ? 'Enter a full folder path.'
      : check?.kind === 'ok' && selected && (check.state === 'not-empty' || check.state === 'file')
        ? 'That folder already exists and is not empty.'
        : null;
  const canClone =
    !!selected && check?.kind === 'ok' && blocked == null && cloning == null && !!folder.trim();

  function close(next: boolean): void {
    if (!next && cloning) return;
    onOpenChange(next);
  }

  async function browse(): Promise<void> {
    if (onHost) {
      setPickingRemote(true);
      return;
    }
    const picked = await window.api.selectDirectory?.();
    if (picked) setFolder(picked);
  }

  async function clone(): Promise<void> {
    if (!canClone || !selected) return;
    const id = crypto.randomUUID();
    setCloning(id);
    setCloneError(null);
    setProgress(null);
    const into = intoFolder && canInto;
    const r = await window.api.hostingRepos
      .clone({
        id,
        provider: selected.provider,
        repoPath: selected.repoPath,
        parent: folder.trim(),
        name: into ? null : selected.folderName,
        intoFolder: into,
        ...(onHost ? { hostId: onHost, transport } : {}),
      })
      .catch(() => ({ error: 'The clone failed.', path: undefined, code: undefined }));
    setCloning(null);
    if (r.path) {
      onOpenChange(false);
      onCloned(r.path, onHost);
      return;
    }
    if (r.code !== 'ECANCELED') setCloneError(r.error ?? 'The clone failed.');
  }

  const textSm = 'text-[length:calc(12px*var(--ui-font-scale,1))]';
  const textXs = 'text-[length:calc(11px*var(--ui-font-scale,1))]';

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent showCloseButton={false} className="max-w-[560px]">
        <DialogHeader>
          <DialogTitle>Clone repository</DialogTitle>
          <DialogDescription>
            Pick a repository from your {providers.map((p) => LABELS[p]).join(' or ')} account.
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-w-0 flex-col gap-3">
          {providers.length > 1 ? (
            <div role="tablist" className="flex gap-1">
              {providers.map((id) => {
                const Icon = ICONS[id];
                return (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={provider === id}
                    disabled={cloning != null}
                    onClick={() => {
                      setProvider(id);
                      setSelected(null);
                    }}
                    className={cn(
                      textSm,
                      'flex h-7 items-center gap-1.5 rounded-md px-2.5 transition-colors',
                      provider === id
                        ? 'bg-accent text-foreground'
                        : 'text-foreground-muted hover:bg-accent/60 hover:text-foreground',
                    )}
                  >
                    <Icon className="size-3.5" />
                    {LABELS[id]}
                  </button>
                );
              })}
            </div>
          ) : null}

          <div className="flex items-center gap-1.5">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-foreground-subtle" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search repositories"
                spellCheck={false}
                autoFocus
                aria-label="Search repositories"
                className={cn(FIELD_CLASS, textSm, 'h-8 pl-8')}
              />
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Reload repositories"
              disabled={list?.loading === true}
              onClick={() => setListTick((t) => t + 1)}
            >
              <RefreshCw className={cn('size-3.5', list?.loading && 'animate-spin')} />
            </Button>
          </div>

          <div
            role="listbox"
            aria-label="Repositories"
            className="h-[280px] overflow-y-auto rounded-md border border-border bg-surface"
          >
            {list?.error ? (
              <p role="alert" className={cn(textXs, 'p-3 text-destructive')}>
                {list.error}
              </p>
            ) : list?.groups == null ? (
              <p className={cn(textXs, 'flex items-center gap-2 p-3 text-foreground-muted')}>
                <Loader2 className="size-3.5 animate-spin" />
                Loading repositories…
              </p>
            ) : visible.length === 0 ? (
              <p className={cn(textXs, 'p-3 leading-snug text-foreground-muted')}>
                {query.trim()
                  ? 'No repository matches the search.'
                  : provider === 'github'
                    ? 'No repositories found. A fine-grained token lists only the repositories it was granted.'
                    : 'No repositories found.'}
              </p>
            ) : (
              visible.map((group) => (
                <div key={group.owner} role="group" aria-label={group.owner}>
                  <div
                    className={cn(
                      textXs,
                      'sticky top-0 z-10 flex items-center gap-1.5 border-b border-border bg-surface px-3 py-1.5 font-medium text-foreground-muted',
                    )}
                  >
                    <span className="truncate">{group.owner}</span>
                    {group.personal ? <span className="text-foreground-subtle">you</span> : null}
                  </div>
                  {group.repos.map((repo) => {
                    const isPicked = selected?.repoPath === repo.repoPath;
                    return (
                      <button
                        key={repo.repoPath}
                        type="button"
                        role="option"
                        aria-selected={isPicked}
                        disabled={cloning != null}
                        onClick={() => setSelected(repo)}
                        className={cn(
                          'flex w-full min-w-0 flex-col items-start gap-0.5 px-3 py-1.5 text-left transition-colors',
                          isPicked ? 'bg-primary/15' : 'hover:bg-accent',
                        )}
                      >
                        <span
                          className={cn(
                            textSm,
                            'flex min-w-0 items-center gap-1.5 text-foreground',
                          )}
                        >
                          <span className="truncate">{repo.displayName}</span>
                          {repo.private ? (
                            <Lock
                              aria-label="Private"
                              className="size-3 shrink-0 text-foreground-subtle"
                            />
                          ) : null}
                        </span>
                        {repo.description ? (
                          <span className={cn(textXs, 'w-full truncate text-foreground-muted')}>
                            {repo.description}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ))
            )}
            {list?.truncated && !list.error ? (
              <p className={cn(textXs, 'px-3 py-2 text-foreground-subtle')}>
                Only the first 1000 repositories are listed - search to narrow them down.
              </p>
            ) : null}
          </div>

          {offerHosts ? (
            <RunOnPicker
              label="On"
              localLabel="This computer"
              addServer={false}
              value={onHost}
              onChange={changeMachine}
              unavailable={(id) =>
                statuses[id]?.state === 'connected'
                  ? null
                  : `${hosts.find((h) => h.id === id)?.label ?? 'The server'} is unreachable`
              }
            />
          ) : null}

          <label className="flex flex-col gap-1.5">
            <span className={cn(textSm, 'font-medium text-foreground')}>
              {onHost ? `Where to clone to on ${hostLabel}` : 'Where to clone to'}
            </span>
            <span className="flex gap-1.5">
              <input
                value={folder}
                onChange={(e) => setFolder(e.target.value)}
                spellCheck={false}
                disabled={cloning != null}
                aria-invalid={blocked != null}
                className={cn(FIELD_CLASS, textSm, 'h-8 min-w-0 flex-1 font-mono')}
              />
              <Button
                variant="outline"
                size="sm"
                type="button"
                disabled={cloning != null}
                onClick={() => void browse()}
              >
                <FolderOpen className="size-3.5" />
                Browse
              </Button>
            </span>
          </label>

          {onHost && pickingRemote ? (
            <RemoteFolderPicker
              hostId={onHost}
              onCancel={() => setPickingRemote(false)}
              onPick={(path) => {
                setPickingRemote(false);
                setFolder(path);
              }}
            />
          ) : null}

          {onHost ? (
            <div className="flex items-center gap-2">
              <div role="radiogroup" aria-label="Clone over" className="flex gap-1">
                {(['ssh', 'https'] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    role="radio"
                    aria-checked={transport === t}
                    disabled={cloning != null}
                    onClick={() => setTransport(t)}
                    className={cn(
                      textXs,
                      'rounded border px-2 py-0.5 font-medium',
                      transport === t
                        ? 'border-primary bg-primary/10 text-foreground'
                        : 'border-border text-foreground-muted',
                    )}
                  >
                    {t === 'ssh' ? 'SSH' : 'HTTPS'}
                  </button>
                ))}
              </div>
              <span className={cn(textXs, 'text-foreground-subtle')}>
                {transport === 'ssh'
                  ? `With ${hostLabel}'s own keys, or this computer's while Forward SSH agent is on.`
                  : `With ${hostLabel}'s own credential helper.`}
              </span>
            </div>
          ) : null}

          {canInto ? (
            <label className="flex cursor-pointer items-center gap-2.5">
              <Checkbox
                checked={intoFolder}
                disabled={cloning != null}
                onCheckedChange={(v) => setIntoFolder(v === true)}
              />
              <span className={cn(textSm, 'text-foreground')}>Clone directly into this folder</span>
            </label>
          ) : null}

          {blocked ? (
            <p role="alert" className={cn(textXs, 'text-destructive')}>
              {blocked}
            </p>
          ) : selected && check?.kind === 'ok' ? (
            <p className={cn(textXs, 'min-w-0 break-all text-foreground-muted')}>
              Clones into <span className="font-mono text-foreground">{check.target}</span>
            </p>
          ) : null}

          {cloning ? (
            <div className="flex flex-col gap-1.5" aria-live="polite">
              <span className={cn(textXs, 'text-foreground-muted')}>
                {cloneProgressText(progress)}
              </span>
              <div
                role="progressbar"
                aria-label="Clone progress"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progress?.overall ?? 0}
                className="h-1 overflow-hidden rounded-full bg-accent"
              >
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-200"
                  style={{ width: `${progress?.overall ?? 0}%` }}
                />
              </div>
            </div>
          ) : null}

          {cloneError ? (
            <p role="alert" className={cn(textXs, 'leading-snug text-destructive')}>
              {cloneError}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          {cloning ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void window.api.hostingRepos.cancelClone(cloning)}
            >
              Stop
            </Button>
          ) : (
            <Button variant="outline" size="sm" onClick={() => close(false)}>
              Cancel
            </Button>
          )}
          <Button size="sm" disabled={!canClone} onClick={() => void clone()}>
            {cloning ? <Loader2 className="size-3.5 animate-spin" /> : null}
            {cloning ? 'Cloning…' : 'Clone'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
