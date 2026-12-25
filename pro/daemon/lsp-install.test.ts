import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { hostServerDir, installLanguageServerOnHost, integrityMatches } from './lsp-install';
import type { LspInstallArgs } from '../../src/main/daemon/protocol';

/**
 * An npm language server installed on a host - with real
 * npm-shaped tarballs (`package/` at the top) and the system's own tar.
 */

const scratch: string[] = [];
afterEach(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});
const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'lspi-'));
  scratch.push(d);
  return d;
};

/** An npm tarball: `package/package.json` plus `files`. */
function tarball(pkg: object, files: Record<string, string> = {}): Buffer {
  const src = dir();
  mkdirSync(join(src, 'package'), { recursive: true });
  writeFileSync(join(src, 'package', 'package.json'), JSON.stringify(pkg));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(src, 'package', name, '..'), { recursive: true });
    writeFileSync(join(src, 'package', name), body);
  }
  const out = join(dir(), 'pkg.tgz');
  execFileSync('tar', ['-czf', out, '-C', src, 'package']);
  return readFileSync(out);
}

const sri = (body: Buffer): string =>
  `sha512-${createHash('sha512').update(body).digest('base64')}`;

const PYRIGHT_URL = 'https://registry.npmjs.org/pyright/-/pyright-1.1.411.tgz';

function pyright(): { body: Buffer; args: LspInstallArgs } {
  const body = tarball(
    { name: 'pyright', version: '1.1.411', bin: { 'pyright-langserver': 'langserver.index.js' } },
    { 'langserver.index.js': 'console.log("lsp")' },
  );
  return {
    body,
    args: {
      installId: '0f6c2b1e-9b3c-4a55-8f2e-1d3c4b5a6e7f',
      languageId: 'python',
      version: '1.1.411',
      tarballs: [{ name: 'pyright', url: PYRIGHT_URL, integrity: sri(body) }],
    },
  };
}

const noTake = (): Buffer | null => null;

describe('installing a language server on a host', () => {
  it('fetches on the host, unpacks into language-servers/<id>/<version> and writes the manifest', async () => {
    const root = dir();
    const { body, args } = pyright();
    const download = vi.fn(async () => body);
    const ticks: Array<[number, number]> = [];
    const res = await installLanguageServerOnHost(args, noTake, (d, t) => ticks.push([d, t]), {
      root,
      download,
    });
    expect(res).toEqual({ ok: true });
    expect(download).toHaveBeenCalledWith(PYRIGHT_URL);
    const installed = hostServerDir(root, 'python', '1.1.411');
    expect(JSON.parse(readFileSync(join(installed, 'manifest.json'), 'utf8'))).toEqual({
      package: 'pyright',
      version: '1.1.411',
      entry: 'langserver.index.js',
    });
    expect(readFileSync(join(installed, 'langserver.index.js'), 'utf8')).toContain('lsp');
    // No staging folder and no download left behind.
    expect(readdirSync(join(root, 'language-servers', 'python'))).toEqual(['1.1.411']);
    expect(readdirSync(installed).some((n) => n.startsWith('.double0-download'))).toBe(false);
    expect(ticks).toEqual([
      [0, 1],
      [1, 1],
    ]);
  });

  it('lays locked deps flat in node_modules, scoped names included', async () => {
    const root = dir();
    const main = tarball(
      {
        name: 'yaml-language-server',
        version: '1.24.0',
        bin: { 'yaml-language-server': 'bin/yaml' },
      },
      { 'bin/yaml': 'x' },
    );
    const dep = tarball({ name: '@vscode/l10n', version: '0.0.18' }, { 'index.js': 'l10n' });
    const bodies: Record<string, Buffer> = { main, dep };
    const res = await installLanguageServerOnHost(
      {
        installId: '0f6c2b1e-9b3c-4a55-8f2e-1d3c4b5a6e7f',
        languageId: 'yaml',
        version: '1.24.0',
        tarballs: [
          { name: 'yaml-language-server', url: 'main', integrity: sri(main) },
          { name: '@vscode/l10n', url: 'dep', integrity: sri(dep) },
        ],
      },
      noTake,
      () => undefined,
      { root, download: async (url) => bodies[url] },
    );
    expect(res).toEqual({ ok: true });
    const installed = hostServerDir(root, 'yaml', '1.24.0');
    expect(
      readFileSync(join(installed, 'node_modules', '@vscode', 'l10n', 'index.js'), 'utf8'),
    ).toBe('l10n');
  });

  /** A tampered (or wrong) tarball never lands, whichever way it came. */
  it('refuses a tarball whose integrity does not match and leaves nothing behind', async () => {
    const root = dir();
    const { args } = pyright();
    const other = tarball(
      { name: 'pyright', version: '1.1.411', bin: 'evil.js' },
      { 'evil.js': 'x' },
    );
    const res = await installLanguageServerOnHost(args, noTake, () => undefined, {
      root,
      download: async () => other,
    });
    expect(res).toMatchObject({ ok: false, code: 'EINTEGRITY' });
    expect(existsSync(hostServerDir(root, 'python', '1.1.411'))).toBe(false);
    expect(existsSync(`${hostServerDir(root, 'python', '1.1.411')}.partial`)).toBe(false);

    // A relayed body is checked on the host too.
    const relayed = await installLanguageServerOnHost(
      { ...args, tarballs: [{ ...args.tarballs[0], transferId: 't1' }] },
      () => other,
      () => undefined,
      { root, download: async () => Buffer.alloc(0) },
    );
    expect(relayed).toMatchObject({ ok: false, code: 'EINTEGRITY' });
  });

  it('answers ENOEGRESS when the host cannot reach the registry', async () => {
    const root = dir();
    const { args } = pyright();
    const res = await installLanguageServerOnHost(args, noTake, () => undefined, {
      root,
      download: async () => {
        throw new Error('curl: (6) Could not resolve host: registry.npmjs.org');
      },
    });
    expect(res).toMatchObject({ ok: false, code: 'ENOEGRESS' });
    expect(existsSync(join(root, 'language-servers', 'python', '1.1.411.partial'))).toBe(false);
  });

  /** The relay path: the laptop fetched (and checked) the tarball and sent it. */
  it('installs from relayed bodies without fetching anything', async () => {
    const root = dir();
    const { body, args } = pyright();
    const download = vi.fn(async () => Buffer.alloc(0));
    const take = vi.fn((id: string) => (id === 't1' ? body : null));
    const res = await installLanguageServerOnHost(
      { ...args, tarballs: [{ ...args.tarballs[0], transferId: 't1' }] },
      take,
      () => undefined,
      { root, download },
    );
    expect(res).toEqual({ ok: true });
    expect(download).not.toHaveBeenCalled();
    expect(take).toHaveBeenCalledWith('t1');
    expect(existsSync(join(hostServerDir(root, 'python', '1.1.411'), 'manifest.json'))).toBe(true);
  });

  it('fails a relayed install whose body never arrived', async () => {
    const root = dir();
    const { args } = pyright();
    const res = await installLanguageServerOnHost(
      { ...args, tarballs: [{ ...args.tarballs[0], transferId: 't1' }] },
      noTake,
      () => undefined,
      { root, download: async () => Buffer.alloc(0) },
    );
    expect(res).toMatchObject({ ok: false, code: 'EINSTALL' });
  });

  it('refuses a language or version the registry does not pin', async () => {
    const { args } = pyright();
    const root = dir();
    expect(
      await installLanguageServerOnHost({ ...args, version: '0.0.1' }, noTake, () => undefined, {
        root,
      }),
    ).toMatchObject({ ok: false, code: 'EINSTALL' });
    expect(
      await installLanguageServerOnHost({ ...args, languageId: 'go' }, noTake, () => undefined, {
        root,
      }),
    ).toMatchObject({ ok: false, code: 'EINSTALL' });
  });

  it('checks npm integrity strings', () => {
    const body = Buffer.from('x');
    expect(integrityMatches(body, sri(body))).toBe(true);
    expect(integrityMatches(body, sri(Buffer.from('y')))).toBe(false);
    expect(integrityMatches(body, 'md5-abc')).toBe(false);
    expect(() => hostServerDir('/home/emmaw/.double0', 'python', '../../etc')).toThrow();
  });
});
