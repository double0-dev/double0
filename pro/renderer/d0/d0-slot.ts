import { Bot } from 'lucide-react';
import type { ProSettingsSection } from '@renderer/lib/extension/types';
import { AgentToolsSection } from './agent-tools-section';

/** Settings › Agent tools: the per-project `d0` switches and what agents did. */
export const agentToolsSettingsSection: ProSettingsSection = {
  id: 'agent-tools',
  label: 'Agent tools',
  icon: Bot,
  description:
    'What agents may do with the d0 command, per project - and what they did, with Undo.',
  Body: AgentToolsSection,
};
