import { Workflow } from 'lucide-react';
import type { RailTool } from '@renderer/lib/extension/types';
import { PipelinesDockPanel } from './pipelines-dock-panel';
import { PipelinesRailBadge, PipelinesToolProvider } from './pipelines-parts';
import { PipelinesView } from './pipelines-view';

/**
 * The Pipelines tool window (⌘6): GitLab CI pipelines and GitHub Actions runs.
 * Shown only while the project has the capability ticked on a connected
 * provider - core's `railTabAvailable` keeps that gate.
 */
export const pipelinesTool: RailTool = {
  id: 'pipelines',
  icon: Workflow,
  label: 'Pipelines',
  Provider: PipelinesToolProvider,
  DockPanel: PipelinesDockPanel,
  View: PipelinesView,
  Badge: PipelinesRailBadge,
};
