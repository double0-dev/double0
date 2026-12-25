import { ipcRenderer } from 'electron';

/**
 * Commit message drafts: main reads the
 * staged changes and runs the user's own Claude Code once, headless. Both
 * replies carry an error variant, so a locked answer passes on as one.
 */
export type CommitDraftReply =
  { summary: string; description: string; model: string } | { error: string; code?: string };

export const shipBridge = {
  /**
   * Draft a message for what is staged in `root` (and the amended commit with
   * `amend`), under the Claude login of the first of `ptyIds` that reported
   * one; `model` empty = the small default.
   */
  draftCommit: (args: {
    root: string;
    amend?: boolean;
    /** Every uncommitted change, untracked files included (the session drawer), not the index. */
    all?: boolean;
    /** false = a summary line only; absent or true = a description too. */
    body?: boolean;
    ptyIds?: string[];
    model?: string;
  }): Promise<CommitDraftReply> => ipcRenderer.invoke('ship:draftCommit', args),
  /**
   * Draft a pull / merge request's title (`summary`) and description for the
   * branch `head` (the checked-out one when absent) against `base`.
   */
  draftRequest: (args: {
    root: string;
    base: string;
    head?: string;
    body?: boolean;
    ptyIds?: string[];
    model?: string;
  }): Promise<CommitDraftReply> => ipcRenderer.invoke('ship:draftRequest', args),
  /** Whether Claude Code is there to draft with - where `root` lives, or on this computer. */
  draftStatus: (
    root?: string,
  ): Promise<
    | { available: true }
    | { available: false; reason: 'not-installed' | 'host-down' }
    | { error: string; code?: string }
  > => ipcRenderer.invoke('ship:draftStatus', root === undefined ? {} : { root }),
  draftCancel: (root: string): Promise<{ ok: true } | { error: string; code?: string }> =>
    ipcRenderer.invoke('ship:draftCancel', { root }),
};
