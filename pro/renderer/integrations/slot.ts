import { useCallback, useMemo } from 'react';
import { parentFolder, trimSeparators } from '@renderer/lib/path-within';
import { z } from 'zod';
import type { IntegrationsSlot, RepoTool } from '@renderer/lib/extension/types';
import {
  ensureIntegrationsLoaded,
  getIntegrationStates,
  integrationsBridge,
  pipelinesAvailable,
  projectRepoFolder,
  repoOfferedFor,
  useIntegrationSnapshot,
  type HostingProviderId,
} from './state';

/**
 * The connected accounts on core's shared surfaces
 * (integrations are Pro; `RendererExtension.integrations`): the repo pickers'
 * filter, the Pipelines tab's availability, a torn-off window's repo folder,
 * and the settings document's `integrations` section.
 */

// One provider's `{ git?, pipelines? }` ticks - partial, because a project only
// records the capabilities it explicitly chose.
const capabilityTicksSchema = z.object({
  git: z.boolean().optional(),
  pipelines: z.boolean().optional(),
});

// What one GitHub/GitLab connection contributes to the document: its choices,
// never its credentials (PATs, SSH keys and the ~/.ssh/config wiring stay on
// each machine; an account is re-connected per machine). Every field optional
// (absent = keep). The email rule mirrors main's (`integrations:setIdentity`)
// so a bad value fails here, with a path, instead of silently at the IPC.
const integrationPreferencesSchema = z.object({
  capabilities: capabilityTicksSchema.optional(),
  projects: z.record(z.string().min(1), capabilityTicksSchema).optional(),
  identity: z
    .object({
      name: z.string().min(1),
      email: z
        .string()
        .trim()
        .min(1)
        .refine((v) => v.includes('@') && !/\s/.test(v), 'must be an email address'),
    })
    .nullable()
    .optional(),
});

/** Settings › Integrations, the exportable part: per-provider ticks + commit identity. */
export const integrationsDocSchema = z.object({
  github: integrationPreferencesSchema.optional(),
  gitlab: integrationPreferencesSchema.optional(),
});

export type IntegrationsDoc = z.infer<typeof integrationsDocSchema>;

const PROVIDERS: readonly HostingProviderId[] = ['github', 'gitlab'];

/**
 * The integration choices, from the shared store main keeps fed. Undefined
 * until that store has its first snapshot (the section is then simply absent
 * from the document = keep); `ensureIntegrationsLoaded` is what export awaits.
 */
export function collectIntegrationPreferences(): IntegrationsDoc | undefined {
  void ensureIntegrationsLoaded();
  const states = getIntegrationStates();
  if (!states) return undefined;
  return Object.fromEntries(
    PROVIDERS.map((provider) => [provider, states[provider].preferences]),
  ) as IntegrationsDoc;
}

/**
 * Main stores the choices (connected or not) and broadcasts the new state back
 * into the shared store; the call can't fail validation (the schema above is at
 * least as strict as main's), so it's not awaited - like every other store,
 * apply is synchronous. A provider absent from the section = keep.
 */
export function applyIntegrationPreferences(doc: IntegrationsDoc): void {
  for (const provider of PROVIDERS) {
    const preferences = doc[provider];
    if (preferences) void integrationsBridge()?.applySettings?.(provider, preferences);
  }
}

/**
 * Whether Pipelines can show for a project. Null until loaded: the store is
 * empty for a beat at startup, and a caller that closed Pipelines then would
 * clobber its persisted state.
 */
export function usePipelinesKnown(projectId: string | null): boolean | null {
  const snap = useIntegrationSnapshot();
  return snap == null ? null : pipelinesAvailable(snap, projectId);
}

/** Which of Pro's rail tools exist for a project (`RendererExtension.useRailToolAvailability`). */
export function useProRailToolAvailability(
  projectId: string | null,
): Readonly<Record<string, boolean | null>> {
  const pipelines = usePipelinesKnown(projectId);
  return useMemo(() => ({ pipelines }), [pipelines]);
}

export const integrationsSlot: IntegrationsSlot = {
  useRepoOffered(tool: RepoTool) {
    const snap = useIntegrationSnapshot();
    // Core's own pick (`git`) aims the git surfaces: the Changes rule.
    const rule = tool === 'pipelines' ? 'pipelines' : 'changes';
    return useCallback((repoPath: string) => repoOfferedFor(snap, repoPath, rule), [snap, rule]);
  },
  useProjectRepoFolder(projectId) {
    return projectRepoFolder(useIntegrationSnapshot()?.scopes ?? [], projectId);
  },
  useRepoFolders() {
    const scopes = useIntegrationSnapshot()?.scopes;
    return useMemo(
      () =>
        (scopes ?? []).flatMap((s) =>
          s.repos?.length ? [trimSeparators(parentFolder(s.repos[0].path))] : [],
        ),
      [scopes],
    );
  },
  settings: {
    key: 'integrations',
    schema: integrationsDocSchema,
    ensureLoaded: ensureIntegrationsLoaded,
    collect: collectIntegrationPreferences,
    apply: (value) => applyIntegrationPreferences(value as IntegrationsDoc),
  },
};
