import type { DetectFs } from './command-detect';

/**
 * An in-memory tree for the command-detect tests: file path → text; folders
 * are implied by the paths. Keys use `/`; the modules join with the host's
 * `path`, so on Windows the lookups arrive with backslashes.
 */
export function memFs(files: Record<string, string>): DetectFs {
  const paths = Object.keys(files);
  const slash = (p: string): string => p.replace(/\\/g, '/');
  const entries = (raw: string, wantDirs: boolean): string[] => {
    const dir = slash(raw);
    const names = new Set<string>();
    for (const p of paths) {
      if (!p.startsWith(`${dir}/`)) continue;
      const rest = p.slice(dir.length + 1).split('/');
      if (rest.length > 1 === wantDirs) names.add(rest[0]);
    }
    return [...names];
  };
  return {
    readText: async (p) => files[slash(p)] ?? null,
    listDirs: async (raw) => entries(raw, true),
    listFiles: async (raw) => entries(raw, false),
    exists: async (raw) => {
      const p = slash(raw);
      return paths.some((f) => f === p || f.startsWith(`${p}/`));
    },
  };
}
