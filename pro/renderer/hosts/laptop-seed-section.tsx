import { useEffect, useId, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react';
import { Checkbox } from '@renderer/components/ui/checkbox';
import { projectsCollection } from '@renderer/lib/collections';
import { useHostStatus } from '@renderer/lib/hosts/host-status';
import { candidateKey, pickSibling, siblingCandidates, type ProjectCandidate } from './siblings';
import {
  SEED_CAP_BYTES,
  readRemoteSeed,
  rememberedTicks,
  seedRows,
  tickedBytes,
  validTicks,
  type SeedRow,
} from './remote-seed';
import { formatBytes, type IgnoredEntry } from '@renderer/lib/worktrees/setup';
import { cn } from '@renderer/lib/utils';
import type { LaptopSeedChoice } from './run-on-types';

export type { LaptopSeedChoice } from './run-on-types';

const TEXT_12 = 'text-[length:calc(12px*var(--ui-font-scale,1))]';
const TEXT_11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';

const isErr = (v: unknown): v is { error: string } =>
  !!v && typeof v === 'object' && typeof (v as { error?: unknown }).error === 'string';

/**
 * The local sibling of a host project: this computer's project
 * with the same origin as the host's session folder. Several exact matches
 * are offered as a choice, the one the pair last used first.
 */
function useLocalSiblings(hostId: string, remoteFolder: string, hostProjectId: string) {
  const [state, setState] = useState<
    | { state: 'loading' }
    | { state: 'none' }
    | { state: 'ready'; candidates: ProjectCandidate[]; auto: ProjectCandidate | null }
  >({ state: 'loading' });
  useEffect(() => {
    let live = true;
    setState({ state: 'loading' });
    void (async () => {
      const there = await window.api.projects
        .origins(hostId, [remoteFolder])
        .catch((err: unknown) => ({ error: String(err) }));
      if (!live) return;
      const origin = isErr(there) ? null : (there.origins[0]?.origin ?? null);
      const local = projectsCollection.toArray
        .filter((p) => !p.hostId && p.path)
        .map((p) => ({ id: p.id, name: p.name, path: p.path! }));
      if (!origin || local.length === 0) return setState({ state: 'none' });
      const here = await window.api.projects
        .origins(
          null,
          local.map((p) => p.path),
        )
        .catch((err: unknown) => ({ error: String(err) }));
      if (!live) return;
      if (isErr(here)) return setState({ state: 'none' });
      const candidates = siblingCandidates(origin, local, here.origins).filter(
        (c): c is ProjectCandidate => c.kind === 'project',
      );
      if (candidates.length === 0) return setState({ state: 'none' });
      // The local project this host project was last seeded from.
      const memory = readRemoteSeed();
      const lastSource = Object.keys(memory).find((id) => memory[id]?.[hostProjectId]);
      setState({ state: 'ready', candidates, auto: pickSibling(candidates, lastSource) });
    })();
    return () => {
      live = false;
    };
  }, [hostId, remoteFolder, hostProjectId]);
  return state;
}

/**
 * New Session's "Copy from this computer…":
 * when a worktree is cut on a host and this computer has the same
 * repository, its ignored files (`.env`, local config) are listed with their
 * sizes, NOTHING ticked the first time (the pair's last ticks after
 * that), build output disabled across platforms. The ticks land in the new
 * worktree 0600, after the host project's own seed.
 *
 * `source` is the local project when it is known (Run on from a local
 * project); otherwise the host's session folder is matched to a local
 * project by origin.
 */
export function LaptopSeedSection({
  hostId,
  hostLabel,
  hostProjectId,
  source,
  remoteFolder,
  onChange,
}: {
  hostId: string;
  hostLabel: string;
  hostProjectId: string;
  source: { projectId: string; root: string } | null;
  /** The host folder the session works in - matched by origin when `source` is null. */
  remoteFolder: string;
  onChange: (choice: LaptopSeedChoice | null) => void;
}) {
  if (source) {
    return (
      <SeedList
        hostId={hostId}
        hostLabel={hostLabel}
        hostProjectId={hostProjectId}
        source={source}
        onChange={onChange}
      />
    );
  }
  return (
    <MatchedSeedList
      hostId={hostId}
      hostLabel={hostLabel}
      hostProjectId={hostProjectId}
      remoteFolder={remoteFolder}
      onChange={onChange}
    />
  );
}

function MatchedSeedList({
  hostId,
  hostLabel,
  hostProjectId,
  remoteFolder,
  onChange,
}: {
  hostId: string;
  hostLabel: string;
  hostProjectId: string;
  remoteFolder: string;
  onChange: (choice: LaptopSeedChoice | null) => void;
}) {
  const found = useLocalSiblings(hostId, remoteFolder, hostProjectId);
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => {
    setPicked(found.state === 'ready' && found.auto ? candidateKey(found.auto) : null);
  }, [found]);
  useEffect(() => {
    if (found.state !== 'ready' || !picked) onChange(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- report on change only
  }, [found.state, picked]);
  if (found.state !== 'ready') return null;
  const chosen = found.candidates.find((c) => candidateKey(c) === picked) ?? null;
  return (
    <div className="flex flex-col gap-1.5">
      {found.candidates.length > 1 && (
        <label className={cn(TEXT_12, 'flex items-center gap-2 text-foreground-muted')}>
          Copy from
          <select
            aria-label="Project on this computer"
            value={picked ?? ''}
            onChange={(e) => setPicked(e.target.value || null)}
            className="min-w-0 flex-1 rounded border border-border bg-input px-1.5 py-1 text-foreground"
          >
            <option value="">Nothing from this computer</option>
            {found.candidates.map((c) => (
              <option key={candidateKey(c)} value={candidateKey(c)}>
                {c.name} - {c.repoPath ?? c.path}
                {c.match === 'possible' ? ` (origin ${c.origin})` : ''}
              </option>
            ))}
          </select>
        </label>
      )}
      {chosen && (
        <SeedList
          key={candidateKey(chosen)}
          hostId={hostId}
          hostLabel={hostLabel}
          hostProjectId={hostProjectId}
          source={{
            projectId: chosen.projectId,
            root: chosen.repoRoot ?? chosen.repoPath ?? chosen.path,
          }}
          onChange={onChange}
        />
      )}
    </div>
  );
}

function SeedList({
  hostId,
  hostLabel,
  hostProjectId,
  source,
  onChange,
}: {
  hostId: string;
  hostLabel: string;
  hostProjectId: string;
  source: { projectId: string; root: string };
  onChange: (choice: LaptopSeedChoice | null) => void;
}) {
  const status = useHostStatus(hostId);
  const hostPlatform = status?.facts?.platform ?? null;
  const [entries, setEntries] = useState<IgnoredEntry[] | null>(null);
  const [root, setRoot] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ticks, setTicks] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const rowId = useId();

  useEffect(() => {
    let live = true;
    setEntries(null);
    setError(null);
    void window.api.git
      .ignoredEntries(source.root, { sizes: true, fileSizes: true })
      .then((res) => {
        if (!live) return;
        if (res.error) setError(res.error);
        else {
          setRoot(res.root ?? null);
          setEntries(res.entries ?? []);
        }
      })
      .catch((err: unknown) => live && setError(String(err)));
    return () => {
      live = false;
    };
  }, [source.root]);

  const rows: SeedRow[] = useMemo(
    () =>
      entries
        ? seedRows(entries, {
            localPlatform: window.api?.files?.thisMachine?.() ?? '',
            hostPlatform,
            hostLabel,
          })
        : [],
    [entries, hostPlatform, hostLabel],
  );

  // The pair's last ticks, re-checked against what is offered now.
  useEffect(() => {
    if (!entries) return;
    const remembered = rememberedTicks(readRemoteSeed(), source.projectId, hostProjectId) ?? [];
    const valid = validTicks(rows, remembered);
    setTicks(valid);
    if (valid.length > 0) setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per listing
  }, [entries]);

  const weight = tickedBytes(rows, ticks);
  const overCap = weight.bytes > SEED_CAP_BYTES;
  useEffect(() => {
    if (!entries || !root) {
      onChange(null);
      return;
    }
    onChange({ sourceProjectId: source.projectId, sourceRoot: root, paths: ticks, overCap });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- report on change only
  }, [entries, root, ticks, overCap, source.projectId]);

  if (error) return null; // not a checkout here (or unreadable): nothing to offer
  const offered = rows.length;
  const summary =
    entries === null
      ? 'Reading this computer’s ignored files…'
      : offered === 0
        ? 'This computer’s checkout has no ignored files to copy.'
        : ticks.length === 0
          ? `Nothing ticked - ${offered} ignored ${offered === 1 ? 'entry' : 'entries'} on this computer`
          : `${ticks.length} ticked - ${formatBytes(weight.bytes)}${weight.unknown ? '+' : ''}`;

  return (
    <div
      className="flex flex-col gap-1.5 rounded-md border border-border p-2"
      data-testid="laptop-seed"
    >
      <button
        type="button"
        aria-expanded={open}
        disabled={entries === null || offered === 0}
        onClick={() => setOpen((v) => !v)}
        className={cn(TEXT_12, 'flex items-center gap-1.5 text-left font-medium text-foreground')}
      >
        {entries === null ? (
          <Loader2 className="size-3.5 animate-spin text-foreground-muted" />
        ) : open ? (
          <ChevronDown className="size-3.5 text-foreground-muted" />
        ) : (
          <ChevronRight className="size-3.5 text-foreground-muted" />
        )}
        Copy from this computer…
        <span className="ml-auto font-normal text-foreground-muted">{summary}</span>
      </button>
      {open && entries && offered > 0 && (
        <>
          <p className={cn(TEXT_11, 'text-foreground-subtle')}>
            Ticked files land in the new worktree on {hostLabel}, readable only by you, after its
            own worktree setup.
          </p>
          <ul className="flex max-h-48 flex-col gap-0.5 overflow-y-auto">
            {rows.map((r, i) => {
              const on = ticks.includes(r.path);
              const disabled = r.state === 'refused';
              const id = `${rowId}-${i}`;
              return (
                <li
                  key={r.path}
                  className={cn(TEXT_12, 'flex items-center gap-2 px-1', disabled && 'opacity-60')}
                  title={r.note}
                >
                  <Checkbox
                    id={id}
                    aria-label={r.path}
                    checked={on}
                    disabled={disabled}
                    onCheckedChange={(v) =>
                      setTicks((prev) =>
                        validTicks(rows, v ? [...prev, r.path] : prev.filter((p) => p !== r.path)),
                      )
                    }
                  />
                  {/* The name ticks the box too. */}
                  <label
                    htmlFor={id}
                    className={cn(
                      'min-w-0 flex-1 truncate font-mono',
                      disabled ? 'cursor-not-allowed' : 'cursor-pointer',
                    )}
                  >
                    {r.path}
                  </label>
                  {r.note && <span className="shrink-0 text-foreground-subtle">{r.note}</span>}
                  <span className="shrink-0 font-mono text-foreground-muted">
                    {r.bytes !== undefined ? formatBytes(r.bytes) : '-'}
                  </span>
                </li>
              );
            })}
          </ul>
          {overCap && (
            <p role="alert" className={cn(TEXT_12, 'text-destructive')}>
              The ticked files come to {formatBytes(weight.bytes)} - at most{' '}
              {formatBytes(SEED_CAP_BYTES)} can be copied. Untick some.
            </p>
          )}
        </>
      )}
    </div>
  );
}
