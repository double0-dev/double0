import { useMemo } from 'react';
import { Play } from 'lucide-react';
import type { CommandScope } from '@renderer/lib/search/search-workspace-bridge';
import type { SearchCandidate } from '@renderer/lib/search/types';
import { detectedId, savedNameFor, useDetectedCommands } from './detected-commands';
import { savedCommandLabel, useProjectCommands } from './saved-commands';

/**
 * The Search Everywhere palette's Commands tab: the active session's saved
 * (project) and detected (folder) commands. Each carries a `run` request the
 * palette hands to the session's dock. An app without extensions has no dock, so no tab.
 */
export function usePaletteCommands(scope: CommandScope | null, open: boolean): SearchCandidate[] {
  const savedCommands = useProjectCommands(scope?.projectId);
  const detected = useDetectedCommands(scope?.cwd, open && scope != null);
  return useMemo((): SearchCandidate[] => {
    if (!scope) return [];
    const saved = savedCommands.map((c) => ({
      id: `command:${c.id}`,
      kind: 'command' as const,
      title: savedCommandLabel(c),
      subtitle: c.name.trim() ? c.command || 'blank terminal' : undefined,
      hint: 'saved',
      icon: Play,
      run: { id: c.id, name: c.name, command: c.command, openPreview: c.openPreview },
    }));
    const found = detected.groups.flatMap((g) =>
      g.commands.map((c) => ({
        id: `command:${detectedId(c.key)}`,
        kind: 'command' as const,
        title: savedNameFor(g, c),
        subtitle: c.detail,
        hint: g.kind === 'vscode' ? 'tasks.json' : 'package.json',
        icon: Play,
        run: { id: detectedId(c.key), name: c.name, command: c.command, openPreview: false },
      })),
    );
    return [...saved, ...found];
  }, [scope, savedCommands, detected.groups]);
}
