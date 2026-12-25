import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hostAgentDir, installHostAgent } from './host-chat-install';
import type { ChatInstallArgs } from './pro-protocol';

/**
 * A binary ACP agent relayed to a host and unpacked there
 * - with a real tar archive and the system's own tar.
 */

const scratch: string[] = [];
afterEach(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});
const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'hci-'));
  scratch.push(d);
  return d;
};

/** A tar archive holding `bin/kimi`. */
function archive(): Buffer {
  const src = dir();
  mkdirSync(join(src, 'bin'));
  writeFileSync(join(src, 'bin', 'kimi'), '#!/bin/sh\necho acp\n', { mode: 0o644 });
  const out = join(dir(), 'kimi.tar');
  execFileSync('tar', ['-cf', out, '-C', src, 'bin']);
  return readFileSync(out);
}

const base = (body: Buffer, over: Partial<ChatInstallArgs> = {}): ChatInstallArgs => ({
  agentId: 'kimi',
  version: '1.2.0',
  transferId: 't1',
  archive: 'tar',
  sha256: createHash('sha256').update(body).digest('hex'),
  cmd: './bin/kimi',
  args: ['acp', '--quiet mode'],
  env: { KIMI_MODE: 'acp' },
  ...over,
});

describe('installing a binary agent on a host', () => {
  it('unpacks under agents/bin/<id>/<version>, makes it runnable and answers the command', async () => {
    const binRoot = join(dir(), 'agents', 'bin');
    const body = archive();
    const res = await installHostAgent(base(body), body, {
      binRoot,
      platform: 'linux',
      arch: 'x64',
    });
    const exe = join(binRoot, 'kimi', '1.2.0', 'bin', 'kimi');
    expect(res).toEqual({ command: `KIMI_MODE=acp ${exe} acp '--quiet mode'` });
    expect(statSync(exe).mode & 0o111).not.toBe(0);
    // The downloaded archive is not left beside it.
    expect(existsSync(join(binRoot, 'kimi', '1.2.0', '.download.tar'))).toBe(false);
  });

  it('refuses a download that fails its sha256, before writing anything', async () => {
    const binRoot = join(dir(), 'agents', 'bin');
    const body = archive();
    const res = await installHostAgent(base(body, { sha256: 'b'.repeat(64) }), body, {
      binRoot,
      platform: 'linux',
      arch: 'x64',
    });
    expect(res).toEqual({ error: 'The download failed its sha256 check.' });
    expect(existsSync(binRoot)).toBe(false);
  });

  it('cleans up an archive that lacks the command, and a body that never arrived', async () => {
    const binRoot = join(dir(), 'agents', 'bin');
    const body = archive();
    const res = await installHostAgent(base(body, { cmd: 'bin/other' }), body, {
      binRoot,
      platform: 'linux',
      arch: 'x64',
    });
    expect(res).toMatchObject({ error: expect.stringContaining('bin/other') });
    expect(existsSync(join(binRoot, 'kimi', '1.2.0'))).toBe(false);
    expect(
      await installHostAgent(base(body), null, { binRoot, platform: 'linux', arch: 'x64' }),
    ).toEqual({
      error: 'The download did not arrive.',
    });
  });

  it('installs a raw executable as is', async () => {
    const binRoot = join(dir(), 'agents', 'bin');
    const body = Buffer.from('#!/bin/sh\necho acp\n');
    const res = await installHostAgent(
      base(body, { archive: 'raw', cmd: 'kimi', args: [], env: {} }),
      body,
      {
        binRoot,
        platform: 'linux',
        arch: 'arm64',
      },
    );
    expect(res).toEqual({ command: join(binRoot, 'kimi', '1.2.0', 'kimi') });
  });

  it('keeps every install folder under the bin root', () => {
    expect(() => hostAgentDir('/home/emmaw/.double0/agents/bin', '..', '..')).toThrow();
    expect(hostAgentDir('/home/emmaw/.double0/agents/bin', 'kimi', '1.0')).toBe(
      '/home/emmaw/.double0/agents/bin/kimi/1.0',
    );
  });
});
