import { createContext, useContext } from 'react';
import type { MergeRequest, MergeRequestsContext } from './merge-requests-view';

// Context + hook for the Changes dock's MERGE REQUESTS section and the MR
// panel (see workspace/changes/merge-requests-provider.tsx). JSX-free in lib/
// so component files export only components.

export type MergeRequestsValue = {
  /** What main answered about the repo; null until the first answer. */
  context: MergeRequestsContext | null;
  /** Every open MR/PR; null until loaded (or while unavailable). */
  items: MergeRequest[] | null;
  error: string | null;
  loading: boolean;
  /** The MR the right panel shows; null = the panel belongs to the graph. */
  selected: MergeRequest | null;
  /** Show an MR in the panel and reveal its source branch tip in the graph. */
  select: (mr: MergeRequest | null) => void;
  /** Ask main again, skipping its cache. */
  refresh: () => void;
  /** Ask again and open request `number` in the panel once it is listed (just created). */
  reveal: (number: number) => void;
  /** A branch just pushed that has no open request: offered one, once per branch. */
  offer: string | null;
  dismissOffer: () => void;
  /** The checked-out branch was just merged here: offer to switch to its target and pull. */
  merged: { source: string; target: string } | null;
  noteMerged: (source: string, target: string) => void;
  dismissMerged: () => void;
};

export const MergeRequestsContextValue = createContext<MergeRequestsValue | null>(null);

/** Null outside a provider (a torn-off window without the Changes tool). */
export function useMergeRequests(): MergeRequestsValue | null {
  return useContext(MergeRequestsContextValue);
}
