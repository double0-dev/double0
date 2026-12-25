/**
 * Run on's "Clone it there" reaches the hosting-repos
 * handlers (they read the connected accounts) through Pro's preload bridge.
 */

/** A running clone's progress, as main reports it (hosting-repos/model.ts). */
export type CloneProgress = {
  phase: 'preparing' | 'receiving' | 'resolving' | 'checkout';
  /** The phase's own percent, as git prints it. */
  percent: number;
  /** The whole clone, 0-100: each phase weighted by its usual share of the time. */
  overall: number;
};

export type HostCloneBridge = {
  cloneFromProject(req: {
    id: string;
    projectPath: string;
    hostId: string;
    parent: string;
    name: string;
    transport?: 'ssh' | 'https';
  }): Promise<{ path?: string; error?: string; code?: string }>;
  cancelClone(id: string): Promise<{ ok?: boolean; error?: string }>;
  onCloneProgress(cb: (id: string, progress: CloneProgress) => void): () => void;
};

/** The clone bridge (Pro's preload). */
export function hostCloneBridge(): HostCloneBridge | undefined {
  return (window.api as unknown as { hostingRepos?: HostCloneBridge } | undefined)?.hostingRepos;
}

/**
 * The line over the clone bar: the phase in plain words and its own percent.
 * Null progress = git has not reported yet (resolving the host, signing in).
 */
export function cloneProgressText(progress: CloneProgress | null): string {
  if (!progress) return 'Connecting…';
  const words: Record<CloneProgress['phase'], string> = {
    preparing: 'Preparing',
    receiving: 'Downloading',
    resolving: 'Resolving changes',
    checkout: 'Checking out files',
  };
  return `${words[progress.phase]} - ${progress.percent}%`;
}
