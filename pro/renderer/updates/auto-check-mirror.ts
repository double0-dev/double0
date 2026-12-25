import { getUpdateSettings, subscribeUpdateSettings } from './settings';

type AutoCheckSink = { setAutoCheck: (value: boolean) => unknown };

/**
 * Settings › General › "Check for updates automatically" into main, which owns
 * the check timers: once now - main defaults to checking, and a single window
 * telling it the user's real choice is enough (main keeps one flag) - and on
 * every change, here or in another window (the store re-reads on `storage`).
 * Started by the renderer extension's `start()`, never at module load (the
 * extension is installed after every module loaded).
 */
export function mirrorAutoCheck(sink: AutoCheckSink = window.api.updater): () => void {
  void sink.setAutoCheck(getUpdateSettings().autoCheck);
  return subscribeUpdateSettings((s) => void sink.setAutoCheck(s.autoCheck));
}
