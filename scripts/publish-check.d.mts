export type Finding = { rule: string; line: number; detail: string };
export function tokenHash(token: string): string;
export const DENYLIST: string;
export function readDenylist(): Set<string> | null;
export function parseDenylist(text: string): Set<string>;
export function checkText(text: string, denied?: Set<string>): Finding[];
export function checkPath(path: string): string | null;
export function checkFiles(
  root: string,
  files: string[],
  denied: Set<string>,
): (Finding & { path: string })[];
export function repositoryFiles(root: string): string[];
export function main(argv?: string[], cwd?: string): number;
