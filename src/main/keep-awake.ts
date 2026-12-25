import { BrowserWindow, ipcMain, powerSaveBlocker } from 'electron';
import { isTrustedSender } from './ipc-util';

/**
 * Keep awake: the header's cup toggle holds off display sleep (and with it
 * system idle sleep) while it is on - for a long agent run the user wants to
 * watch, or one that must not stop because the machine slept.
 *
 * One switch for the whole app, not per window: Electron's
 * `prevent-display-sleep` blocker works on every platform (an IOKit power
 * assertion on macOS, `SetThreadExecutionState` on Windows, the session's
 * inhibit service on Linux). Never persisted - it ends with the app, and a
 * launch never starts holding the screen on by itself.
 */

/** The bits of `powerSaveBlocker` this uses - injected in tests. */
export interface SleepBlocker {
  start(type: 'prevent-display-sleep'): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
}

/** The switch's state, independent of Electron. */
export class KeepAwake {
  private id: number | null = null;

  constructor(private readonly blocker: SleepBlocker) {}

  get on(): boolean {
    return this.id !== null && this.blocker.isStarted(this.id);
  }

  /** Turns it on or off; answers the state after the change. */
  set(on: boolean): boolean {
    if (on && !this.on) {
      this.id = this.blocker.start('prevent-display-sleep');
    } else if (!on && this.id !== null) {
      if (this.blocker.isStarted(this.id)) this.blocker.stop(this.id);
      this.id = null;
    }
    return this.on;
  }
}

const CHANNELS = ['keepAwake:get', 'keepAwake:set'] as const;

export function registerKeepAwakeIpc(blocker: SleepBlocker = powerSaveBlocker): () => void {
  const state = new KeepAwake(blocker);
  const broadcast = (on: boolean): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('keepAwake:changed', on);
    }
  };

  ipcMain.handle('keepAwake:get', (event) => (isTrustedSender(event) ? state.on : false));
  ipcMain.handle('keepAwake:set', (event, on: unknown) => {
    if (!isTrustedSender(event)) return state.on;
    if (typeof on !== 'boolean') return state.on;
    const was = state.on;
    const now = state.set(on);
    if (now !== was) broadcast(now);
    return now;
  });

  return () => {
    for (const channel of CHANNELS) ipcMain.removeHandler(channel);
    // Teardown at quit: the blocker ends with the process anyway, but a
    // disposed module must hold nothing.
    state.set(false);
  };
}
