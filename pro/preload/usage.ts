import { ipcRenderer, type IpcRendererEvent } from 'electron';
import type { UsageSnapshot } from '../main/usage/agent-usage-model';

/**
 * The plan usage popover (pro/main/usage/agent-usage.ts): every Claude Code /
 * Codex account a tab ran under, its last known limit windows, and which
 * account each pty's agent runs under - pulled once, then pushed whole on
 * every change.
 */
export const usageBridge = {
  get: (): Promise<UsageSnapshot | null> => ipcRenderer.invoke('usage:get'),
  refresh: (opts?: { force?: boolean }): Promise<UsageSnapshot | null> =>
    ipcRenderer.invoke('usage:refresh', { force: opts?.force === true }),
  onChanged: (cb: (snapshot: UsageSnapshot) => void): (() => void) => {
    const handler = (_e: IpcRendererEvent, snapshot: UsageSnapshot): void => cb(snapshot);
    ipcRenderer.on('usage:changed', handler);
    return () => ipcRenderer.removeListener('usage:changed', handler);
  },
};
