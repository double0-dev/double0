import { Blocks, GitPullRequest } from 'lucide-react';
import type { ProSettingsSection } from '@renderer/lib/extension/types';
import { ChangesSettingsSection } from '../changes/changes-settings-section';
import { IntegrationsSection } from './integrations-section';

/**
 * Settings › Integrations (Pro as a whole - nothing in the core
 * build uses a connected account) and Settings › Changes (the diff font and
 * style of Pro's Changes surfaces).
 */
export const integrationsSettingsSection: ProSettingsSection = {
  id: 'integrations',
  label: 'Integrations',
  icon: Blocks,
  description: 'Connect git hosting accounts, then choose what each project uses them for.',
  Body: IntegrationsSection,
};

export const changesSettingsSection: ProSettingsSection = {
  id: 'changes',
  label: 'Changes',
  icon: GitPullRequest,
  description: 'Font for the Changes tool’s diff view.',
  Body: ChangesSettingsSection,
};
