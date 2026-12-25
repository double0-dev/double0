export type LatestYml = {
  version: string | null;
  releaseDate: string | null;
  files: Array<{ url: string; sha512?: string; size?: number; [k: string]: unknown }>;
};
export type FeedFile = {
  name: string;
  url: string;
  size: number | null;
  sha512: string | null;
  arch: string;
  kind?: string;
};
export type ReleaseEntry = {
  version: string;
  date: string;
  notes: string[];
  files: { mac: FeedFile[]; windows: FeedFile[]; linux: FeedFile[] };
};
export function parseLatestYml(text: string): LatestYml;
export function parseNotes(markdown: string): string[];
export function classifyFile(
  name: string,
): { platform: 'mac' | 'windows' | 'linux'; arch: string; kind?: string } | null;
export function buildRelease(input: {
  version: string;
  date: string;
  notes: string[];
  ymls: LatestYml[];
  base: string;
}): ReleaseEntry;
export const PLATFORM_YMLS: Record<string, string[]>;
export function draftProblems(input: {
  version: string;
  ymls: Record<string, string>;
  assets: { name: string; size: number; state?: string }[];
}): string[];
export function main(): void;
