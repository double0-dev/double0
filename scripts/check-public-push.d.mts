export const PRIVATE_ROOTS: readonly string[];
export const MAINTAINER: string;
export function isPublicRemote(url: string | undefined): boolean;
export function pushProblems(
  lines: string[],
  opts: {
    cwd: string;
    privateRoots?: readonly string[];
    maintainer?: string;
    denied: Set<string>;
    remote?: string;
  },
): string[];
