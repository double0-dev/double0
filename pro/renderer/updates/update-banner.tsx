import { ChevronRight, Download, X } from 'lucide-react';
import { requestOpenSettings } from '@renderer/lib/settings/open-settings';
import {
  dismissUpdateBanner,
  formatBytes,
  isPreparingInstall,
  isUpdateBannerVisible,
  useDismissedUpdateVersion,
  useUpdaterState,
} from './update-store';

/**
 * The once-per-version "double0 vX is available" banner at the top of the
 * workspace pane.
 * *Download* jumps to
 * Settings → General → Updates - that row owns the download and its progress -
 * *What's new* opens the release's page, × hides it for this version.
 * Once an in-place update is staged (`installMode: 'restart'`) the action is
 * *Restart to update* and needs no detour through Settings.
 */
export function UpdateBanner() {
  const state = useUpdaterState();
  const dismissed = useDismissedUpdateVersion();
  if (!isUpdateBannerVisible(state, dismissed) || !state.info) return null;
  const { version, file } = state.info;
  const size = formatBytes(file?.size);
  const restartReady = state.phase === 'ready' && state.installMode === 'restart';
  const actionLabel = restartReady
    ? 'Restart to update'
    : state.phase === 'ready'
      ? 'Open installer'
      : isPreparingInstall(state)
        ? 'Preparing…'
        : state.phase === 'downloading'
          ? 'Downloading…'
          : 'Download';

  return (
    <div
      role="status"
      data-testid="update-banner"
      className="flex h-8 shrink-0 items-center gap-2 border-b border-border bg-accent px-3"
    >
      <Download className="size-3.5 shrink-0 text-primary" />
      <span className="truncate text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold text-foreground">
        double0 v{version} is {restartReady ? 'ready to install' : 'available'}
      </span>
      <span className="text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle">
        ·
      </span>
      <span className="flex min-w-0 items-center gap-1 truncate text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
        {size && <span>{size} ·</span>}
        <button
          type="button"
          onClick={() => void window.api?.updater?.openWhatsNew()}
          className="underline-offset-2 transition-colors hover:text-foreground hover:underline"
        >
          What&apos;s new
        </button>
      </span>
      <div className="flex-1" />
      <button
        type="button"
        onClick={() => {
          if (restartReady) {
            // A refusal (nothing staged after all) is explained where the
            // update lives: Settings → General shows the row's state.
            void window.api?.updater
              ?.restart()
              .then((r) => {
                if (r?.error) requestOpenSettings('general');
              })
              .catch(() => requestOpenSettings('general'));
            return;
          }
          requestOpenSettings('general');
          if (state.phase === 'available') void window.api?.updater?.download();
          if (state.phase === 'ready') void window.api?.updater?.openInstaller();
        }}
        className="flex h-[18px] items-center gap-1 rounded-full bg-primary px-2 text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-primary-foreground transition-opacity hover:opacity-90"
      >
        {actionLabel}
        <ChevronRight className="size-[11px]" />
      </button>
      <button
        type="button"
        aria-label="Dismiss update banner"
        onClick={() => dismissUpdateBanner(version)}
        className="flex size-5 items-center justify-center rounded text-foreground-muted transition-colors hover:bg-muted hover:text-foreground"
      >
        <X className="size-3" />
      </button>
    </div>
  );
}
