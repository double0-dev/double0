import { Activity } from 'lucide-react';
import type { RailTool } from '@renderer/lib/extension/types';
import { OverviewBadge, OverviewContent, OverviewPanel, OverviewProvider } from './overview-parts';

/** The Overview tool window (⌘9): every session of every project at a glance. */
export const overviewTool: RailTool = {
  id: 'overview',
  icon: Activity,
  label: 'Overview',
  Provider: OverviewProvider,
  DockPanel: OverviewPanel,
  View: OverviewContent,
  Badge: OverviewBadge,
};
