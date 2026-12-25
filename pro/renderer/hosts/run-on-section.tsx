import { useEffect, useState } from 'react';
import { GitBranch, Info, Loader2 } from 'lucide-react';
import { RemoteFolderPicker } from './remote-folder-picker';
import { RunOnPicker } from './run-on-picker';
import { SiblingSetup } from './sibling-setup';
import { hostProjectAt, plainProjectName, tildePath } from './host-projects';
import { projectsCollection } from '@renderer/lib/collections';
import { useHostStatuses } from '@renderer/lib/hosts/host-status';
import {
  candidateKey,
  pickSibling,
  readSiblingMemory,
  rememberPick,
  repoNameOf,
  runsPlainOn,
  siblingCandidates,
  writeSiblingMemory,
  type ProjectCandidate,
} from './siblings';
import { useHosts } from './hosts-store';
import { cn } from '@renderer/lib/utils';
import type { RunOnChoice } from './run-on-types';

export type { RunOnChoice } from './run-on-types';

const TEXT_12 = 'text-[length:calc(12px*var(--ui-font-scale,1))]';
const TEXT_11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';

type Lookup =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'error'; error: string }
  | {
      state: 'no-source';
      /** `not-repo`: the folder is in no checkout; `no-origin`: a checkout without origin. */
      kind: 'not-repo' | 'no-origin';
      /** The folder's (or the checkout's) name, for the notice. */
      name: string;
      /** The checkouts directly under a `not-repo` folder (a folder-of-repos project). */
      repos: { name: string; path: string }[];
    }
  | {
      state: 'ready';
      origin: string;
      sourceFolder: string;
      candidates: ProjectCandidate[];
    };

const baseName = (path: string): string =>
  path
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() || path;

const isErr = (v: unknown): v is { error: string } =>
  !!v && typeof v === 'object' && typeof (v as { error?: unknown }).error === 'string';

/**
 * New Session's "Run on" for a LOCAL project:
 * This computer or a host. Picking a host looks for the host's copy of
 * this repository by origin - one project is used, several are listed (the
 * pick is remembered per project and host), none offers the clone search,
 * "Clone it there" and "Add a folder". The session then starts under that
 * sibling project; a project never spans machines.
 */
export function RunOnSection({
  projectId,
  sourceFolder,
  hostId,
  onHostChange,
  onChoice,
  onPickRoot,
}: {
  projectId: string;
  /** The local folder the session would run in (the dialog's root, else the project). */
  sourceFolder: string;
  hostId: string | null;
  onHostChange: (hostId: string | null) => void;
  onChoice: (choice: RunOnChoice) => void;
  /** Sets the dialog's Session root - the notice's repo buttons call it. */
  onPickRoot?: (path: string) => void;
}) {
  const hosts = useHosts();
  const statuses = useHostStatuses();
  const label = hosts.find((h) => h.id === hostId)?.label ?? 'the server';
  const connected = hostId ? statuses[hostId]?.state === 'connected' : true;
  const [lookup, setLookup] = useState<Lookup>({ state: 'idle' });
  const [picked, setPicked] = useState<string | null>(null);
  // Bumped when a project was added on the host (a found clone, a clone, a folder).
  const [version, setVersion] = useState(0);
  // Git repository (default) or a plain terminal - remembered per project and host.
  const [plain, setPlain] = useState(false);
  const [folder, setFolder] = useState<string | null>(null);
  const [pickingFolder, setPickingFolder] = useState(false);
  const home = hostId ? (statuses[hostId]?.facts?.home ?? null) : null;
  useEffect(() => {
    setPlain(hostId ? runsPlainOn(readSiblingMemory(), projectId, hostId) : false);
    setFolder(null);
  }, [hostId, projectId]);
  const plainFolder = folder ?? home;
  // The project the plain terminal's sessions go under: the one already made
  // for that folder there, else a new one named after the host (its home).
  const plainExisting = hostId && plainFolder ? hostProjectAt(hostId, plainFolder) : null;
  const plainName = plainFolder
    ? (plainExisting?.name ?? plainProjectName(label, plainFolder, home))
    : '';

  useEffect(() => {
    if (!hostId || !connected || plain) {
      setLookup({ state: 'idle' });
      return;
    }
    let live = true;
    setLookup({ state: 'loading' });
    void (async () => {
      const src = await window.api.projects
        .origins(null, [sourceFolder])
        .catch((err: unknown) => ({ error: String(err) }));
      if (!live) return;
      if (isErr(src)) return setLookup({ state: 'error', error: src.error });
      const entry = src.origins[0];
      if (!entry?.origin) {
        if (entry?.root) {
          return setLookup({
            state: 'no-source',
            kind: 'no-origin',
            name: baseName(entry.root),
            repos: [],
          });
        }
        // A folder of repos: offer its checkouts, so the fix is one click.
        const children = await window.api.git.childRepos(sourceFolder).catch(() => ({ repos: [] }));
        if (!live) return;
        return setLookup({
          state: 'no-source',
          kind: 'not-repo',
          name: baseName(sourceFolder),
          repos: children.repos ?? [],
        });
      }
      const onHost = projectsCollection.toArray
        .filter((p) => p.hostId === hostId && p.path)
        .map((p) => ({ id: p.id, name: p.name, path: p.path! }));
      let origins: Awaited<ReturnType<typeof window.api.projects.origins>> = { origins: [] };
      if (onHost.length > 0) {
        origins = await window.api.projects
          .origins(
            hostId,
            onHost.map((p) => p.path),
          )
          .catch((err: unknown) => ({ error: String(err) }));
        if (!live) return;
        if (isErr(origins)) return setLookup({ state: 'error', error: origins.error });
      }
      const candidates = siblingCandidates(entry.origin, onHost, origins.origins).filter(
        (c): c is ProjectCandidate => c.kind === 'project',
      );
      const remembered = readSiblingMemory()[projectId]?.picks[hostId];
      const auto = pickSibling(candidates, remembered);
      setPicked(auto ? candidateKey(auto) : null);
      setLookup({
        state: 'ready',
        origin: entry.origin,
        sourceFolder: entry.root ?? sourceFolder,
        candidates,
      });
    })();
    return () => {
      live = false;
    };
  }, [hostId, connected, plain, sourceFolder, projectId, version]);

  const candidates = lookup.state === 'ready' ? lookup.candidates : [];
  const target = candidates.find((c) => candidateKey(c) === picked) ?? null;
  const several = candidates.length > 1 || candidates.some((c) => c.match === 'possible');
  useEffect(() => {
    onChoice({
      hostId,
      target: hostId && connected && !plain ? target : null,
      several,
      sourceRoot: lookup.state === 'ready' ? lookup.sourceFolder : null,
      plain:
        hostId && connected && plain && plainFolder
          ? { folder: plainFolder, name: plainName }
          : null,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- report on change only
  }, [hostId, connected, target, several, lookup, plain, plainFolder, plainName]);

  const repoFlow = !!hostId && connected && !plain;

  return (
    <div className="flex flex-col gap-2" data-testid="new-session-run-on-picker">
      <RunOnPicker
        value={hostId}
        onChange={onHostChange}
        localLabel="This computer"
        addServer={false}
        unavailable={(id) =>
          statuses[id]?.state === 'connected'
            ? null
            : `${hosts.find((h) => h.id === id)?.label ?? 'The server'} is unreachable`
        }
      />
      {hostId && !connected && (
        <p data-testid="run-on-unreachable" className={cn(TEXT_12, 'text-warning')}>
          {label} is unreachable - connect it in Settings › Hosts, or pick This computer.
        </p>
      )}
      {hostId && connected && (
        <div role="radiogroup" aria-label={`How to run on ${label}`} className="flex gap-1.5">
          {(
            [
              [false, 'Git repository'],
              [true, 'Plain terminal'],
            ] as const
          ).map(([value, text]) => (
            <button
              key={text}
              type="button"
              role="radio"
              aria-checked={plain === value}
              onClick={() => setPlain(value)}
              className={cn(
                TEXT_12,
                'rounded-md border px-2.5 py-1 font-medium transition-colors',
                plain === value
                  ? 'border-primary bg-primary/10 text-foreground'
                  : 'border-border text-foreground-muted hover:bg-muted',
              )}
            >
              {text}
            </button>
          ))}
        </div>
      )}
      {hostId && connected && plain && (
        <div data-testid="run-on-plain" className={cn(TEXT_12, 'flex flex-col gap-0.5')}>
          {plainFolder ? (
            <>
              <p className="flex flex-wrap items-center gap-1.5 text-foreground-muted">
                Opens a terminal in{' '}
                <span className="font-mono text-foreground">{tildePath(plainFolder, home)}</span> on{' '}
                {label} - no git.
                <button
                  type="button"
                  onClick={() => setPickingFolder(true)}
                  className="font-medium text-foreground underline-offset-2 hover:underline"
                >
                  Change
                </button>
              </p>
              <p data-testid="run-on-plain-project" className="text-foreground-subtle">
                Sessions go under the project{' '}
                <span className="font-medium text-foreground-muted">{plainName}</span>
                {plainExisting ? '.' : ', added on first launch.'}
              </p>
            </>
          ) : (
            <p className="flex items-center gap-1.5 text-foreground-muted">
              <Loader2 className="size-3.5 animate-spin" />
              Reading {label}&apos;s home folder…
            </p>
          )}
        </div>
      )}
      {pickingFolder && hostId && (
        <RemoteFolderPicker
          hostId={hostId}
          onCancel={() => setPickingFolder(false)}
          onPick={(path) => {
            setPickingFolder(false);
            setFolder(path);
          }}
        />
      )}
      {repoFlow && lookup.state === 'loading' && (
        <p className={cn(TEXT_12, 'flex items-center gap-1.5 text-foreground-muted')}>
          <Loader2 className="size-3.5 animate-spin" />
          Looking for this repository on {label}…
        </p>
      )}
      {repoFlow && lookup.state === 'error' && (
        <p role="alert" className={cn(TEXT_12, 'text-destructive')}>
          {lookup.error}
        </p>
      )}
      {repoFlow && lookup.state === 'no-source' && (
        <NoSourceNotice
          kind={lookup.kind}
          name={lookup.name}
          repos={lookup.repos}
          hostLabel={label}
          onPickRoot={onPickRoot}
        />
      )}
      {repoFlow && lookup.state === 'ready' && !several && target && (
        <p data-testid="run-on-target" className={cn(TEXT_12, 'text-foreground')}>
          {label} · {target.name}{' '}
          <span className="font-mono text-foreground-muted">
            ({tildePath(target.repoPath ?? target.path, home)})
          </span>
        </p>
      )}
      {repoFlow && lookup.state === 'ready' && several && (
        <div
          role="radiogroup"
          aria-label={`Project on ${label}`}
          className="flex flex-col gap-1 rounded-md border border-border p-1.5"
        >
          <p className={cn(TEXT_11, 'px-1 text-foreground-subtle')}>
            More than one project on {label} may be {repoNameOf(lookup.origin)} - pick one.
          </p>
          {candidates.map((c) => {
            const key = candidateKey(c);
            return (
              <button
                key={key}
                type="button"
                role="radio"
                aria-checked={picked === key}
                onClick={() => setPicked(key)}
                className={cn(
                  TEXT_12,
                  'flex items-center gap-2 rounded px-1.5 py-1 text-left',
                  picked === key
                    ? 'bg-primary/10 text-foreground'
                    : 'text-foreground-muted hover:bg-muted',
                )}
              >
                <span className="font-medium text-foreground">{c.name}</span>
                <span className="min-w-0 flex-1 truncate font-mono">
                  {tildePath(c.repoPath ?? c.path, home)}
                </span>
                {c.branch && <span className="font-mono">{c.branch}</span>}
                {c.match === 'possible' && (
                  <span className="text-warning" title={c.origin}>
                    origin {c.origin}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
      {repoFlow && lookup.state === 'ready' && candidates.length === 0 && (
        <SiblingSetup
          hostId={hostId}
          sourceFolder={lookup.sourceFolder}
          originUrl={lookup.origin}
          linkedTo={projectId}
          onProject={(newId) => {
            writeSiblingMemory(rememberPick(readSiblingMemory(), projectId, hostId, newId));
            setVersion((v) => v + 1);
          }}
        />
      )}
      {repoFlow && target && (
        <p className={cn(TEXT_11, 'text-foreground-subtle')}>
          Starts from {label}&apos;s {target.branch ?? 'checkout'} - to continue work that is only
          on this computer, use Move to {label} on a session instead.
        </p>
      )}
    </div>
  );
}

/**
 * Why a host cannot take this session yet, and the fix: a folder that is no
 * git checkout lists the repos inside it (a click makes one the Session root);
 * a checkout without origin says to add one. Launch stays off meanwhile.
 */
function NoSourceNotice({
  kind,
  name,
  repos,
  hostLabel,
  onPickRoot,
}: {
  kind: 'not-repo' | 'no-origin';
  name: string;
  repos: { name: string; path: string }[];
  hostLabel: string;
  onPickRoot?: (path: string) => void;
}) {
  const pickable = kind === 'not-repo' && repos.length > 0 && !!onPickRoot;
  return (
    <div
      role="status"
      data-testid="run-on-no-source"
      className={cn(
        TEXT_12,
        'flex flex-col gap-2 rounded-md border border-warning/30 bg-warning/10 px-2.5 py-2 leading-relaxed text-foreground',
      )}
    >
      <p className="flex gap-2">
        <Info className="mt-0.5 size-3.5 shrink-0 text-warning" />
        <span>
          {kind === 'no-origin' ? (
            <>
              <span className="font-medium">{name}</span> has no origin remote, so {hostLabel}{' '}
              cannot find or clone it. Add one (
              <span className="font-mono">git remote add origin &lt;url&gt;</span>), or run on This
              computer.
            </>
          ) : (
            <>
              <span className="font-medium">{name}</span> is not a git repository, so {hostLabel}{' '}
              cannot find or clone it.{' '}
              {pickable
                ? 'Pick the repository this session works in:'
                : 'Pick a repository under Session root, or run on This computer.'}
            </>
          )}
        </span>
      </p>
      {pickable && (
        <div className="flex flex-wrap gap-1.5 pl-5.5">
          {repos.map((r) => (
            <button
              key={r.path}
              type="button"
              onClick={() => onPickRoot(r.path)}
              className="flex items-center gap-1.5 rounded-md border border-border-strong bg-background px-2 py-1 font-mono font-medium text-foreground outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <GitBranch className="size-3 text-foreground-muted" />
              {r.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
