import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The Apple certificate is worth stealing and a build runs hundreds of packages:
// the job that is given the secrets must run none (.github/workflows/release.yml).
const text = readFileSync(
  new URL('../../../.github/workflows/release.yml', import.meta.url),
  'utf8',
);
const jobs = new Map(
  text
    .slice(text.indexOf('\njobs:\n') + '\njobs:\n'.length)
    .split(/^(?= {2}[\w-]+:\n)/m)
    .map((block) => [/^ {2}([\w-]+):/.exec(block)?.[1] ?? '', block] as const),
);

describe('the release workflow', () => {
  it('gives the Apple secrets to the signing job only', () => {
    const holders = [...jobs].filter(([, block]) => block.includes('secrets.')).map(([n]) => n);
    expect(holders).toEqual(['sign-mac']);
    expect(jobs.get('sign-mac')).toContain('environment: release');
  });

  it('runs no dependency in the signing job', () => {
    const job = jobs.get('sign-mac') ?? '';
    expect(job).not.toMatch(/\b(?:pnpm|npm|npx|node|electron-builder)\b/);
    const actions = [...job.matchAll(/uses: ([\w-]+\/[\w-]+)@/g)].map((m) => m[1]);
    expect(new Set(actions)).toEqual(
      new Set(['actions/checkout', 'actions/download-artifact', 'actions/upload-artifact']),
    );
  });

  it('pins every action to a commit', () => {
    for (const [, ref] of text.matchAll(/uses: \S+@(\S+)/g)) expect(ref).toMatch(/^[0-9a-f]{40}$/);
  });
});
