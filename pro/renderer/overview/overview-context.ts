import { createContext, useContext } from 'react';
import type { AgentSession, Project } from '@renderer/lib/collections';
import type { RailToolContext } from '@renderer/lib/extension/types';
import type { SessionDiffStats } from '@renderer/lib/session/use-session-diff-stats';
import type { OverviewModel } from './overview';

/** One Overview model per workspace chrome: the rail badge, panel and view read it. */
export type OverviewState = {
  ctx: RailToolContext;
  model: OverviewModel<AgentSession, Project>;
  stats: ReadonlyMap<string, SessionDiffStats>;
};

export const OverviewContext = createContext<OverviewState | null>(null);

export function useOverviewState(): OverviewState {
  const state = useContext(OverviewContext);
  if (!state) throw new Error('Overview parts render inside OverviewProvider');
  return state;
}
