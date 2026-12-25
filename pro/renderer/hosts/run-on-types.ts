import type { ProjectCandidate } from './siblings';

/**
 * What the New session dialog keeps of Run on and the laptop seed
 * - their pickers are the app's
 * (`RendererExtension.hosts`); the
 * dialog holds the choices in its state and launches with them.
 */

/** What Run on decided, for New Session's Create. */
export type RunOnChoice = {
  /** Null = this computer. */
  hostId: string | null;
  /** The host project the session starts under; null while none is chosen. */
  target: ProjectCandidate | null;
  /** Several candidates were offered: the choice is remembered on Create. */
  several: boolean;
  /**
   * This computer's checkout the session's folder belongs to (its top level)
   * - the laptop seed copies from it. Null until read.
   */
  sourceRoot?: string | null;
  /**
   * "Plain terminal": no repository, no git - the session opens in this
   * folder on the host (a project is made for it on Create). Null = the
   * repository flow above.
   */
  plain?: { folder: string; name: string } | null;
};

/** What the section hands New Session's Create. */
export type LaptopSeedChoice = {
  sourceProjectId: string;
  /** This computer's checkout the paths are relative to. */
  sourceRoot: string;
  paths: string[];
  /** The ticks weigh more than the cap: Create waits. */
  overCap: boolean;
};
