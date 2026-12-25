import { ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  PipelineActionResult,
  PipelinesContext,
  PipelinesSnapshot,
} from '../main/pipelines/types';

/**
 * CI pipelines for the Pipelines tool window (pro/main/pipelines/).
 * Subscribe while the view is open; snapshots push on `pipelines:changed`
 * (poller + GitLab websocket, both main-side; GitHub polls). Actions take provider-native
 * ids from the snapshot rows.
 */
export const pipelinesBridge = {
  /** Whether/why pipelines are (un)available for a project root. */
  getContext: (root: string): Promise<{ context?: PipelinesContext; error?: string }> =>
    ipcRenderer.invoke('pipelines:getContext', { root }),
  /** Cache-first list; `cursor` = next page (Load more), `ref` = branch filter. */
  list: (
    root: string,
    opts?: { cursor?: string | null; ref?: string | null },
  ): Promise<{ snapshot?: PipelinesSnapshot; error?: string }> =>
    ipcRenderer.invoke('pipelines:list', {
      root,
      cursor: opts?.cursor ?? undefined,
      ref: opts?.ref ?? undefined,
    }),
  refresh: (root: string): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('pipelines:refresh', { root }),
  /** Start the feed (poll + socket) for this root; ref-counted per window. */
  subscribe: (root: string): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('pipelines:subscribe', { root }),
  unsubscribe: (root: string): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('pipelines:unsubscribe', { root }),
  onChanged: (cb: (root: string, snapshot: PipelinesSnapshot) => void): (() => void) => {
    const handler = (
      _e: IpcRendererEvent,
      payload: { root: string; snapshot: PipelinesSnapshot },
    ): void => cb(payload.root, payload.snapshot);
    ipcRenderer.on('pipelines:changed', handler);
    return () => ipcRenderer.removeListener('pipelines:changed', handler);
  },
  retry: (root: string, id: string): Promise<PipelineActionResult> =>
    ipcRenderer.invoke('pipelines:retry', { root, id }),
  /** GitHub: re-run only a run's failed jobs (GitLab's retry already does). */
  retryFailed: (root: string, id: string): Promise<PipelineActionResult> =>
    ipcRenderer.invoke('pipelines:retryFailed', { root, id }),
  cancel: (root: string, id: string): Promise<PipelineActionResult> =>
    ipcRenderer.invoke('pipelines:cancel', { root, id }),
  playJob: (root: string, id: string): Promise<PipelineActionResult> =>
    ipcRenderer.invoke('pipelines:playJob', { root, id }),
  retryJob: (root: string, id: string): Promise<PipelineActionResult> =>
    ipcRenderer.invoke('pipelines:retryJob', { root, id }),
  cancelJob: (root: string, id: string): Promise<PipelineActionResult> =>
    ipcRenderer.invoke('pipelines:cancelJob', { root, id }),
  /** The end of a failed job's log, cleaned and masked, for its agent prompt. */
  jobLog: (
    root: string,
    id: string,
  ): Promise<{ log: string; truncated: boolean } | { error: string; code?: string }> =>
    ipcRenderer.invoke('pipelines:jobLog', { root, id }),
};
