import { describe, expect, it, vi } from 'vitest';
import {
  LOG_MAX,
  cleanLog,
  fetchJobLog,
  jobNumber,
  logForAgent,
  maskSecrets,
  readTail,
} from './job-log';

describe('cleanLog', () => {
  it("drops terminal colours, GitHub's timestamps and GitLab's section markers", () => {
    const raw = [
      '2026-11-20T10:00:00.1234567Z \x1b[36mRun pnpm test\x1b[0m',
      'section_start:1732096800:step_script\r\x1b[0K\x1b[32;1m$ pnpm test\x1b[0;m',
      'section_end:1732096801:step_script\r\x1b[0K',
    ].join('\n');
    expect(cleanLog(raw)).toEqual(['Run pnpm test', '$ pnpm test']);
  });

  it('keeps the last state of a line a progress bar rewrote with \\r', () => {
    expect(cleanLog('Downloading 10%\rDownloading 50%\rDownloading 100%')).toEqual([
      'Downloading 100%',
    ]);
  });
});

describe('maskSecrets', () => {
  it('masks tokens a CI did not know to mask', () => {
    // Joined here, so no file holds a string shaped like a real token.
    const keyId = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
    const text = [
      `using ${['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_')}`,
      `GITLAB=${['glpat', 'abcdefghijklmnopqrst'].join('-')}`,
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      'password=hunter2-long',
      'git clone https://emmaw:s3cr3t@github.com/acme/web-dashboard.git',
      `aws ${keyId}`,
    ].join('\n');
    const masked = maskSecrets(text);
    for (const secret of [
      'ghp_abcdefghij',
      'glpat-abcdefgh',
      'eyJhbGciOiJIUzI1NiJ9',
      'hunter2',
      's3cr3t',
      keyId,
    ]) {
      expect(masked, secret).not.toContain(secret);
    }
    expect(masked).toContain('https://emmaw:[masked]@github.com');
  });

  it('masks a private key block whole', () => {
    expect(
      maskSecrets(
        '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaA\n-----END OPENSSH PRIVATE KEY-----',
      ),
    ).toBe('[private key]');
  });

  it('leaves ordinary output alone', () => {
    expect(maskSecrets('Tests: 3 failed, 120 passed')).toBe('Tests: 3 failed, 120 passed');
  });
});

describe('logForAgent', () => {
  it('keeps the lines around the last error, where the cause is', () => {
    const lines = [
      ...Array.from({ length: 300 }, (_, i) => `setup ${i}`),
      'FAIL src/export.test.ts',
      'Error: expected 2 to be 3',
      ...Array.from({ length: 200 }, (_, i) => `teardown ${i}`),
    ];
    const { log, truncated } = logForAgent(lines.join('\n'));
    expect(log).toContain('Error: expected 2 to be 3');
    expect(log).toContain('setup 299');
    expect(log).not.toContain('setup 100');
    expect(log).not.toContain('teardown 100');
    expect(truncated).toBe(true);
  });

  it('keeps the end of a log with no error-looking line', () => {
    const { log } = logForAgent(Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n'));
    expect(log.split('\n').at(-1)).toBe('line 499');
    expect(log).not.toContain('line 100\n');
  });

  it('caps what an agent gets', () => {
    const { log, truncated } = logForAgent(
      Array.from({ length: 300 }, () => `error ${'x'.repeat(400)}`).join('\n'),
    );
    expect(log.length).toBeLessThanOrEqual(LOG_MAX);
    expect(truncated).toBe(true);
  });
});

describe('jobNumber', () => {
  it("takes each provider's job ids and nothing else", () => {
    expect(jobNumber('github', '29384756')).toBe('29384756');
    expect(jobNumber('gitlab', 'gid://gitlab/Ci::Build/4411')).toBe('4411');
    expect(jobNumber('gitlab', '4411')).toBe('4411');
    expect(jobNumber('github', 'gid://gitlab/Ci::Build/4411')).toBeNull();
    expect(jobNumber('gitlab', '../../projects')).toBeNull();
    expect(jobNumber('github', 7)).toBeNull();
  });
});

describe('readTail', () => {
  it('keeps only the end of a long body', async () => {
    const body = 'a'.repeat(5000) + 'END';
    await expect(readTail(new Response(body), 100)).resolves.toMatch(/a+END$/);
    expect((await readTail(new Response(body), 100)).length).toBe(100);
  });
});

describe('fetchJobLog', () => {
  const base = { token: 'ghp_secret', projectRef: 'acme/web-dashboard', job: '7' };

  it("follows GitHub's redirect to its log store WITHOUT the token", async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      url.startsWith('https://api.github.com')
        ? new Response(null, {
            status: 302,
            headers: { location: 'https://results-receiver.actions.example/log?sig=1' },
          })
        : new Response('Run tests\nError: boom\n'),
    );
    const r = await fetchJobLog({
      ...base,
      provider: 'github',
      base: 'https://api.github.com',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(r).toEqual({ log: 'Run tests\nError: boom', truncated: false });
    const [first, second] = fetchImpl.mock.calls as unknown as [string, RequestInit][];
    expect(first[0]).toBe('https://api.github.com/repos/acme/web-dashboard/actions/jobs/7/logs');
    expect((first[1].headers as Record<string, string>).Authorization).toBe('Bearer ghp_secret');
    expect(second[0]).toBe('https://results-receiver.actions.example/log?sig=1');
    expect(second[1].headers).not.toHaveProperty('Authorization');
  });

  it('refuses a redirect that is not https', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(null, { status: 302, headers: { location: 'http://plain.example/log' } }),
    );
    await expect(
      fetchJobLog({
        ...base,
        provider: 'github',
        base: 'https://api.github.com',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).resolves.toMatchObject({ error: expect.stringContaining('unexpected') });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reads GitLab's trace and says when a log has expired", async () => {
    const fetchImpl = vi.fn(async () => new Response('', { status: 410 }));
    const r = await fetchJobLog({
      ...base,
      provider: 'gitlab',
      projectRef: 'acme/production-pipeline',
      base: 'https://gitlab.com',
      job: '4411',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect((fetchImpl.mock.calls as unknown as [string][])[0][0]).toBe(
      'https://gitlab.com/api/v4/projects/acme%2Fproduction-pipeline/jobs/4411/trace',
    );
    expect(r).toMatchObject({
      error: expect.stringContaining('not available any more'),
      status: 410,
    });
  });
});
