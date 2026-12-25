export type ReleaseTarget = {
  name: 'mac' | 'win' | 'linux';
  os: string;
  flags: string;
  yml: string;
};
export const TARGETS: ReleaseTarget[];
export function releaseMatrix(names: string[]): { include: ReleaseTarget[] };
export function main(argv?: string[]): number;
