import { Zap } from 'lucide-react';
import type { ProSettingsSection } from '@renderer/lib/extension/types';
import { AutomationsSection } from './automations-section';

/** Settings › Automations: the user's per-project rules. */
export const automationsSettingsSection: ProSettingsSection = {
  id: 'automations',
  label: 'Automations',
  icon: Zap,
  description:
    'Rules that run a saved command, notify you or send a failed CI log when a session finishes, waits or fails CI.',
  Body: AutomationsSection,
};
