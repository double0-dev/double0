import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { stat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import nodePath, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseOpenArg, vetOpen, type OpenDeps } from './d0-open';

// `d0 open`'s containment: only a file inside the
// session's folder opens - never through `..`, a symlink out, or a path this
// machine reads as a host's - checked on real files.

let root: string;
let folder: string;
let outside: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'd0-open-'));
  folder = join(root, 'acme');
  outside = join(root, 'secrets');
  mkdirSync(join(folder, 'src'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(folder, 'src', 'app.ts'), 'export {};\n');
  writeFileSync(join(outside, 'key.txt'), 'nope\n');
  symlinkSync(join(outside, 'key.txt'), join(folder, 'escape.txt'));
  symlinkSync(outside, join(folder, 'escape-dir'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const local = (hostOfPath: OpenDeps['hostOfPath'] = () => null): OpenDeps => ({
  path: nodePath,
  realpath: (p) => realpath(p),
  isFile: async (p) => (await stat(p)).isFile(),
  hostOfPath,
});

describe('parseOpenArg', () => {
  it('splits off a line and a column', () => {
    expect(parseOpenArg('src/app.ts:12:3')).toEqual({ path: 'src/app.ts', line: 12, column: 3 });
    expect(parseOpenArg('src/app.ts:12')).toEqual({ path: 'src/app.ts', line: 12 });
    expect(parseOpenArg('src/app.ts')).toEqual({ path: 'src/app.ts' });
    expect(parseOpenArg('C:\\acme\\app.ts:4')).toEqual({ path: 'C:\\acme\\app.ts', line: 4 });
    expect(parseOpenArg(':12')).toBeNull();
    expect(parseOpenArg('')).toBeNull();
  });
});

describe('vetOpen', () => {
  it('opens a file inside the folder, relative or absolute, with its position', async () => {
    expect(await vetOpen('src/app.ts:7', folder, null, local())).toEqual({
      ok: true,
      path: join(folder, 'src', 'app.ts'),
      line: 7,
    });
    expect(await vetOpen(join(folder, 'src', 'app.ts'), folder, null, local())).toMatchObject({
      ok: true,
    });
  });

  it('refuses a path that climbs out with ..', async () => {
    const v = await vetOpen(`src/../../secrets/key.txt`, folder, null, local());
    expect(v).toEqual({
      ok: false,
      code: 2,
      err: "only files in this session's folder open from d0",
    });
  });

  it('refuses a symlink inside the folder that points out of it', async () => {
    expect(await vetOpen('escape.txt', folder, null, local())).toMatchObject({
      ok: false,
      code: 2,
    });
    expect(await vetOpen('escape-dir/key.txt', folder, null, local())).toMatchObject({
      ok: false,
      code: 2,
    });
  });

  it('opens the file of a shell whose folder is the real path of a symlinked session folder', async () => {
    // macOS's /tmp is /private/tmp: the client resolves against the shell's
    // real folder, the session row names the symlink.
    const linked = join(root, 'linked');
    symlinkSync(folder, linked);
    const v = await vetOpen(join(realpathSync(folder), 'src', 'app.ts'), linked, null, local());
    expect(v).toEqual({ ok: true, path: join(linked, 'src', 'app.ts') });
  });

  it('says no more than "outside" about a missing path outside the folder', async () => {
    expect(await vetOpen(join(outside, 'nothing'), folder, null, local())).toMatchObject({
      ok: false,
      code: 2,
    });
    expect(await vetOpen('src/nothing.ts', folder, null, local())).toMatchObject({
      ok: false,
      code: 1,
    });
  });

  it('refuses a folder', async () => {
    expect(await vetOpen('src', folder, null, local())).toMatchObject({ ok: false, code: 1 });
  });

  it("refuses a host's path for a local session, and a local path for a host session", async () => {
    // This machine reads the path as the host's (a remote project root).
    const hostPath = local((p) => (p.startsWith(folder) ? 'build-box' : null));
    expect(await vetOpen('src/app.ts', folder, null, hostPath)).toMatchObject({
      ok: false,
      code: 2,
    });
    // A host session whose path this machine reads as local.
    expect(await vetOpen('src/app.ts', folder, 'build-box', local())).toMatchObject({
      ok: false,
      code: 2,
    });
    expect(await vetOpen('src/app.ts', folder, 'build-box', hostPath)).toMatchObject({
      ok: true,
    });
  });

  it('refuses when the session has no folder, and a path with a line break', async () => {
    expect(await vetOpen('src/app.ts', null, null, local())).toMatchObject({ ok: false, code: 2 });
    expect(await vetOpen('src/a\npp.ts', folder, null, local())).toMatchObject({
      ok: false,
      code: 1,
    });
  });
});
