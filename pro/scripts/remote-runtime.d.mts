// Types for pro/scripts/remote-runtime.mjs so electron.vite.config.ts and the
// tests import it under `pnpm typecheck`.
export const PTY_PACKAGE: string;
export const REMOTE_PLATFORMS: string[];
export const REMOTE_ABIS: number[];
export const DOWNLOADED_PLATFORMS: string[];
export const PTY_CACHE_DIR: string;
export type RemotePtyPin = {
  platform: string;
  abi: number;
  url: string;
  sha256: string;
  files: Record<'build/Release/pty.node' | 'build/Release/spawn-helper', string>;
};
export function remotePins(root: string): {
  package: string;
  version: string;
  source: string;
  darwin: RemotePtyPin[];
};
export function sha256Of(bytes: Buffer | string): string;
export function spawnHelperName(abi: number): string;
export function pinProblems(root: string, pin: RemotePtyPin): string[];
type FetchLike = (
  url: string,
) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;
export function fetchDarwinPty(opts: {
  root: string;
  fetchImpl?: FetchLike;
  log?: (message: string) => void;
}): Promise<string[]>;
export function copyDarwinPty(root: string, pkgDst: string): void;
export const BUNDLE_FILE: string;
export function prebuildNames(): string[];
export function buildRemoteRuntime(opts: {
  root: string;
  outDir: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- esbuild's own BuildOptions
  esbuild: { build: (options: any) => Promise<unknown> };
  define?: Record<string, string>;
  /** The `@pro/*` entry aliases (scripts/pro-paths.mjs). */
  alias?: Record<string, string>;
  fetchImpl?: FetchLike;
  log?: (message: string) => void;
}): Promise<void>;
export function checkRemoteRuntime(outDir: string): string[];
export function isDownloadProblem(problem: string): boolean;
