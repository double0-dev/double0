import { useEffect, useRef, useState } from 'react';
import { Download, FolderOpen, LoaderCircle, PackageOpen, RefreshCw, RotateCw } from 'lucide-react';
import { Button } from '@renderer/components/ui/button';
import { useNow } from '@renderer/lib/use-now';
import { cn } from '@renderer/lib/utils';
import {
  formatBytes,
  formatCheckedAgo,
  formatReleased,
  formatTimeLeft,
  isPreparingInstall,
  useUpdaterState,
  type UpdaterState,
} from './update-store';
import { updateUpdateSettings, useUpdateSettings } from './settings';
import { SettingToggleRow } from '@renderer/routes/_app/-components/settings/settings-controls';
import { SHOW_IN_FILE_MANAGER_LABEL } from '@renderer/lib/platform-copy';

/**
 * Settings → General → Application: the **Updates** row (design
 * `Label/Settings · Update states`, one look per updater phase) and the
 * "Check for updates automatically" toggle under it. Everything renders from
 * main's `UpdaterState`; the buttons only send intents over the bridge. In
 * `restart` install mode the download ends in "Restart to update" instead of
 * an installer to open by hand.
 */
export function UpdatesRows() {
  const state = useUpdaterState();
  const { autoCheck } = useUpdateSettings();
  return (
    <>
      <UpdatesRow state={state} />
      <SettingToggleRow
        title="Check for updates automatically"
        description="On launch and every few hours. A banner and a notification tell you when a new version is ready."
        checked={autoCheck}
        onChange={(value) => updateUpdateSettings({ autoCheck: value })}
      />
    </>
  );
}

export function UpdatesRow({ state }: { state: UpdaterState }) {
  const now = useNow();
  const bridge = window.api?.updater;
  const [actionError, setActionError] = useState<string | null>(null);
  // When the download started, for the "about a minute left" hint.
  const startedAt = useRef<number | null>(null);
  useEffect(() => {
    if (state.phase === 'downloading') startedAt.current ??= Date.now();
    else startedAt.current = null;
  }, [state.phase]);
  useEffect(() => setActionError(null), [state.phase]);

  const run = (op: (() => Promise<{ ok?: true; error?: string }>) | undefined): void => {
    if (!op) return;
    void op()
      .then((r) => setActionError(r?.error ?? null))
      // A handler that throws rejects the invoke; without this the click
      // vanishes and the row keeps whatever main last broadcast.
      .catch((err: unknown) => setActionError(err instanceof Error ? err.message : String(err)));
  };

  const info = state.info;
  const version = info ? `v${info.version}` : null;
  const inPlace = state.installMode === 'restart';
  const preparing = isPreparingInstall(state);
  const size = formatBytes(info?.file?.size);
  const badge = (() => {
    switch (state.phase) {
      case 'available':
        return { label: `${version} available`, tone: 'primary' as const };
      case 'downloading':
        return { label: version ?? '', tone: 'primary' as const };
      case 'ready':
        return { label: `${version} ready`, tone: 'primary' as const };
      case 'failed':
        return { label: 'Failed', tone: 'destructive' as const };
      default:
        return null;
    }
  })();

  const description = (() => {
    switch (state.phase) {
      case 'idle':
        return state.autoCheck
          ? 'Checks on launch and every few hours.'
          : 'Automatic checks are off - check now to see if a newer version exists.';
      case 'checking':
        return 'Checking for updates…';
      case 'up-to-date':
        return `You're on the latest version · ${formatCheckedAgo(state.checkedAt, now) ?? 'checked just now'}`;
      case 'available':
        return [size, formatReleased(info?.releaseDate), `you're on v${state.current}`]
          .filter(Boolean)
          .join(' · ');
      case 'downloading': {
        if (preparing) return `Preparing ${version ?? 'the update'} to install…`;
        const p = state.progress;
        const total = formatBytes(p?.total);
        const received = p ? (formatBytes(p.received) ?? '0 MB') : null;
        const left =
          p && startedAt.current
            ? formatTimeLeft(p.received, p.total, startedAt.current, now)
            : null;
        return [
          `Downloading ${version ?? ''}`.trim(),
          received && total ? `${received.replace(/ MB$| KB$/, '')} of ${total}` : null,
          left,
        ]
          .filter(Boolean)
          .join(' · ');
      }
      case 'ready':
        return inPlace
          ? 'Restart double0 to finish updating, or it updates the next time you quit'
          : `${info?.file?.name ?? 'The installer'} is in your Downloads · quit double0, open it and drag the new app into Applications`;
      case 'failed':
        return state.error ?? "Couldn't check for updates";
    }
  })();

  const controls = (() => {
    switch (state.phase) {
      case 'checking':
        return (
          <Button variant="outline" size="sm" disabled className="text-foreground-subtle">
            <LoaderCircle className="size-3.5 animate-spin" />
            Checking…
          </Button>
        );
      case 'available':
        return (
          <>
            <Button
              variant="ghost"
              size="sm"
              className="text-foreground-muted"
              onClick={() => run(bridge?.openWhatsNew)}
            >
              What&apos;s new
            </Button>
            <Button size="sm" disabled={!info?.file} onClick={() => run(bridge?.download)}>
              <Download className="size-3.5" />
              Download
            </Button>
          </>
        );
      case 'downloading':
        return preparing ? (
          <Button variant="outline" size="sm" disabled className="text-foreground-subtle">
            <LoaderCircle className="size-3.5 animate-spin" />
            Preparing…
          </Button>
        ) : (
          <Button variant="outline" size="sm" onClick={() => run(bridge?.cancel)}>
            Cancel
          </Button>
        );
      case 'ready':
        return inPlace ? (
          <Button size="sm" onClick={() => run(bridge?.restart)}>
            <RotateCw className="size-3.5" />
            Restart to update
          </Button>
        ) : (
          <>
            <Button variant="outline" size="sm" onClick={() => run(bridge?.showInFinder)}>
              <FolderOpen className="size-3.5" />
              {SHOW_IN_FILE_MANAGER_LABEL}
            </Button>
            <Button size="sm" onClick={() => run(bridge?.openInstaller)}>
              <PackageOpen className="size-3.5" />
              Open installer
            </Button>
          </>
        );
      case 'failed':
        return (
          <>
            <Button
              variant="ghost"
              size="sm"
              className="text-foreground-muted"
              onClick={() => run(bridge?.openWhatsNew)}
            >
              Open releases
            </Button>
            <Button variant="outline" size="sm" onClick={() => run(bridge?.check)}>
              <RefreshCw className="size-3.5" />
              Try again
            </Button>
          </>
        );
      default:
        return (
          <Button variant="outline" size="sm" onClick={() => run(bridge?.check)}>
            Check for updates
          </Button>
        );
    }
  })();

  return (
    <div className="flex flex-col gap-2" data-testid="updates-row" data-phase={state.phase}>
      <div className="flex items-center gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
          <div className="flex items-center gap-2">
            <p className="text-[length:calc(13px*var(--ui-font-scale,1))] font-medium text-foreground">
              Updates
            </p>
            {badge && (
              <span
                className={cn(
                  'rounded-full px-2 py-px text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold',
                  badge.tone === 'primary'
                    ? 'bg-accent text-primary'
                    : 'border border-destructive text-destructive',
                )}
              >
                {badge.label}
              </span>
            )}
          </div>
          <p
            className={cn(
              'text-xs leading-relaxed',
              state.phase === 'failed' ? 'text-foreground-muted' : 'text-foreground-subtle',
            )}
          >
            {description}
          </p>
          {actionError && <p className="text-xs text-destructive">{actionError}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-2">{controls}</div>
      </div>
      {state.phase === 'downloading' && (
        <div
          role="progressbar"
          aria-label="Download progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={state.progress?.percent ?? undefined}
          className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
        >
          <div
            className={cn(
              'h-full rounded-full bg-primary transition-[width] duration-300',
              state.progress?.percent == null && 'w-1/3 animate-pulse',
            )}
            style={
              state.progress?.percent != null ? { width: `${state.progress.percent}%` } : undefined
            }
          />
        </div>
      )}
    </div>
  );
}
