import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import nodePath, { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostOps, MAX_TRANSFER_BYTES, type OpConnection } from '../../daemon/host-ops';
import type { CallOp, HostOpEvent } from '../../../src/main/daemon/protocol';
import { localRuntime, type HostFs } from '../../../src/main/host-runtime';
import { HostDownError, createRemoteRuntime, type HostOpsChannel } from './remote-runtime';
import {
  UPLOAD_MAX_FILE_BYTES,
  UPLOAD_TEMP_TAG,
  runUpload,
  type UploadRequest,
} from '../../../src/main/upload';

/**
 * The upload engine onto a host: this computer's
 * scratch files as the source, the real remote runtime over the host side's
 * real op handler as the destination, so a large file takes the chunked
 * transfer and the daemon's sha256 check. Fixture host build-box. The local
 * cases are core's (src/main/upload.test.ts).
 */
const scratch: string[] = [];
afterEach(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});
const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'd0up-'));
  scratch.push(d);
  return d;
};

/** Every path under `root`, relative, `/`-separated, sorted (folders end in `/`). */
function tree(root: string): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      if (statSync(p).isDirectory()) {
        out.push(`${r}/`);
        walk(p, r);
      } else out.push(r);
    }
  };
  walk(root, '');
  return out;
}

const local = { fs: localRuntime.fs, path: nodePath };

function request(
  over: Partial<UploadRequest> & Pick<UploadRequest, 'items' | 'destDir'>,
): UploadRequest {
  return { id: 'u1', source: local, dest: local, onClash: 'ask', ...over };
}

/** A host: the remote runtime over host-ops in memory (no socket, no ssh). */
function host(home: string) {
  const bus = new EventEmitter();
  const online = { value: true };
  const calls: { op: CallOp; args: Record<string, unknown> }[] = [];
  const ops = createHostOps({
    home,
    root: join(home, '.double0'),
    env: () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home }),
    watch: { platform: 'linux', maxUserWatches: 100_000 },
  });
  const conn: OpConnection = {
    id: 1,
    emit: (ev: HostOpEvent) =>
      new Promise<void>((r) =>
        setImmediate(() => {
          bus.emit('ev', JSON.parse(JSON.stringify(ev)));
          r();
        }),
      ),
    closed: false,
  };
  const channel: HostOpsChannel = {
    call: async <T>(op: CallOp, args: Record<string, unknown>): Promise<T> => {
      if (!online.value) throw new HostDownError();
      const sent = JSON.parse(JSON.stringify(args)) as Record<string, unknown>;
      calls.push({ op, args: sent });
      const { result, after } = await ops.handle(op, sent, conn);
      if (after) setImmediate(() => void after());
      return JSON.parse(JSON.stringify(result ?? null)) as T;
    },
    onEvent: (l) => {
      bus.on('ev', l);
      return () => bus.off('ev', l);
    },
    onConnected: () => () => undefined,
    onDisconnected: () => () => undefined,
  };
  const rt = createRemoteRuntime('build-box', channel);
  return { side: { fs: rt.fs, path: nodePath.posix }, calls, online, ops };
}

describe('the caps onto a host', () => {
  it("are the host's transfer cap per file", () => {
    expect(UPLOAD_MAX_FILE_BYTES).toBe(MAX_TRANSFER_BYTES);
  });
});

describe('onto a host', () => {
  it('uploads a folder and a large file byte-exact, through checked transfers', async () => {
    const src = dir();
    const home = dir();
    const h = host(home);
    mkdirSync(join(src, 'site'));
    for (let i = 0; i < 20; i++) writeFileSync(join(src, 'site', `p${i}.html`), `<p>${i}</p>`);
    const big = Buffer.alloc(3 * 1024 * 1024 + 11);
    for (let i = 0; i < big.length; i++) big[i] = (i * 13) % 251;
    writeFileSync(join(src, 'video.bin'), big);
    let last = { done: 0, total: 0, bytes: 0, totalBytes: 0 };
    const r = await runUpload(
      request({
        items: [
          { localPath: join(src, 'site'), rel: 'site' },
          { localPath: join(src, 'video.bin'), rel: 'video.bin' },
        ],
        destDir: home,
        dest: h.side,
        onProgress: (p) => (last = p),
      }),
    );
    expect(r).toMatchObject({ ok: true });
    expect(Buffer.compare(readFileSync(join(home, 'video.bin')), big)).toBe(0);
    expect(readFileSync(join(home, 'site', 'p7.html'), 'utf8')).toBe('<p>7</p>');
    expect(last.done).toBe(21);
    expect(last.bytes).toBe(last.totalBytes);
    // The large body went as a transfer with its hash; no file was written
    // under its real name.
    const writes = h.calls.filter((c) => c.op === 'fsOp' && c.args.method === 'writeFile');
    const bigWrite = writes.find((c) => String(c.args.path).includes('video.bin'))!;
    expect(bigWrite.args.transferId).toBeDefined();
    expect(bigWrite.args.sha256).toMatch(/^[0-9a-f]{64}$/);
    for (const w of writes) expect(String(w.args.path)).toContain(UPLOAD_TEMP_TAG);
    expect(tree(home).some((p) => p.includes(UPLOAD_TEMP_TAG))).toBe(false);
  });

  it('stops when the host goes away mid-batch and says so', async () => {
    const src = dir();
    const home = dir();
    const h = host(home);
    for (const n of ['a', 'b', 'c', 'd']) writeFileSync(join(src, n), n);
    let renames = 0;
    const flaky: HostFs = {
      ...h.side.fs,
      rename: (async (from: string, to: string) => {
        renames++;
        if (renames === 2) h.online.value = false;
        return h.side.fs.rename(from, to);
      }) as HostFs['rename'],
    };
    const r = await runUpload(
      request({
        items: ['a', 'b', 'c', 'd'].map((n) => ({ localPath: join(src, n), rel: n })),
        destDir: home,
        dest: { fs: flaky, path: nodePath.posix },
      }),
    );
    expect(r).toMatchObject({ ok: false, unreachable: true });
    expect(existsSync(join(home, 'd'))).toBe(false);
  });

  it('answers unreachable before writing when the host is away from the start', async () => {
    const src = dir();
    const home = dir();
    const h = host(home);
    writeFileSync(join(src, 'a'), 'a');
    h.online.value = false;
    const r = await runUpload(
      request({ items: [{ localPath: join(src, 'a'), rel: 'a' }], destDir: home, dest: h.side }),
    );
    expect(r).toMatchObject({ ok: false, unreachable: true, copied: [] });
  });
});
