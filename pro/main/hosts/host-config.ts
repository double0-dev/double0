import { isValidPort, isValidTarget } from './ssh-target';
import type { HostConfig, HostFacts } from '../../../src/main/host-types';

export type { HostConfig, HostFacts, HostState, HostStatus } from '../../../src/main/host-types';

export const HOST_LABEL_MAX = 64;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

export function parseHostConfig(value: unknown): HostConfig | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== 'string' || !ID_RE.test(v.id)) return null;
  if (
    typeof v.label !== 'string' ||
    v.label.trim().length === 0 ||
    v.label.length > HOST_LABEL_MAX
  ) {
    return null;
  }
  if (!isValidTarget(v.target)) return null;
  const port = v.port ?? null;
  if (port !== null && !isValidPort(port)) return null;
  if (typeof v.forwardAgent !== 'boolean' || typeof v.useInstalledNode !== 'boolean') return null;
  if (typeof v.addedAt !== 'number' || !Number.isFinite(v.addedAt)) return null;
  return {
    id: v.id,
    label: v.label.trim(),
    target: v.target,
    port: port as number | null,
    forwardAgent: v.forwardAgent,
    useInstalledNode: v.useInstalledNode,
    addedAt: v.addedAt,
  };
}

export function parseHostFacts(value: unknown): HostFacts | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const str = (x: unknown): string | null => (typeof x === 'string' ? x : null);
  return {
    platform: str(v.platform),
    libc: v.libc === 'glibc' || v.libc === 'musl' ? v.libc : null,
    home: str(v.home),
    node: str(v.node),
    nodeSource: v.nodeSource === 'managed' || v.nodeSource === 'installed' ? v.nodeSource : null,
    build: str(v.build),
    installedNodeProblem: str(v.installedNodeProblem),
    lastConnectAt: typeof v.lastConnectAt === 'number' ? v.lastConnectAt : null,
  };
}
