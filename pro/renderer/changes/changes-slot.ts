import { GitPullRequest } from 'lucide-react';
import type { GitSlot, RailTool } from '@renderer/lib/extension/types';
import { ChangesDockPanel } from './changes-dock-panel';
import { ChangesGitProvider, ChangesRailBadge, ChangesToolProvider } from './changes-parts';
import { ChangesView } from './changes-view';
import { SessionChangesDrawer } from './session-changes-drawer';

/**
 * The Changes tool window (⌘5): the git client - graph, branches, commit,
 * merge, stash, tags, merge requests.
 */
export const changesTool: RailTool = {
  id: 'changes',
  icon: GitPullRequest,
  label: 'Changes',
  Provider: ChangesToolProvider,
  DockPanel: ChangesDockPanel,
  View: ChangesView,
  Badge: ChangesRailBadge,
  // A session row's worktree icon opens Changes on that branch.
  showsWorktrees: true,
};

/** The git client's provider and the review drawer (its keys: keyboard-commands.ts). */
export const gitSlot: GitSlot = {
  tool: 'changes',
  Provider: ChangesGitProvider,
  Drawer: SessionChangesDrawer,
};
