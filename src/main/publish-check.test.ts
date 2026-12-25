import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { isMain } from '../../scripts/is-main.mjs';
import {
  checkFiles,
  checkPath,
  checkText,
  parseDenylist,
  tokenHash,
} from '../../scripts/publish-check.mjs';

// The repository is public: what must never be in it (scripts/publish-check.mjs).
// `pnpm quality` runs the check itself over every file. The values here are put
// together at run time, or this file would be its own finding.

const denied = parseDenylist(
  `# names\nsha256:${tokenHash('Wilson')}\nsha256:${tokenHash('emmaw@example.com')}\nsha256:${tokenHash('acme-releases')}\n`,
);
const rules = (text: string): string[] => checkText(text, denied).map((f) => f.rule);

describe('denied names', () => {
  it('matches a word whatever its case or accents, and says only where', () => {
    expect(checkText('first line\nBy Emma WILSON', denied)).toEqual([
      { rule: 'identity', line: 2, detail: 'a denied name' },
    ]);
    expect(rules('emma wilsón')).toEqual(['identity']);
    expect(rules('Emma Wilsonova')).toEqual([]);
  });

  it('matches an address and a hyphenated name as a whole', () => {
    expect(rules('mail emmaw@example.com')).toEqual(['identity']);
    expect(rules('the acme-releases bucket')).toEqual(['identity']);
    expect(rules('my-acme-releases-prod')).toEqual(['identity']);
    expect(rules('const byEmmaWilson = 1')).toEqual(['identity']);
    expect(rules('acme publishes releases')).toEqual([]);
  });
});

describe('machine paths', () => {
  it('flags a home folder, in prose or in a string literal, on either platform', () => {
    const home = (name: string): string => ['', 'Users', name, 'code'].join('/');
    expect(rules(home('someone'))).toEqual(['machine path']);
    expect(rules(['C:', 'Users', 'someone', 'x'].join('\\'))).toEqual(['machine path']);
    expect(rules(['C:', 'Users', 'someone', 'x'].join('\\\\'))).toEqual(['machine path']);
    // In prose and in a shell line, where no slash follows the name.
    const bare = ['', 'Users', 'someone'].join('/');
    for (const text of [`cd ${bare} && ls`, `(${bare})`, `at ${bare}, then`, `HOME=${bare}:`])
      expect(rules(text), text).toEqual(['machine path']);
    expect(rules(home('emmaw'))).toEqual([]);
    expect(rules(['', 'Users', '...'].join('/'))).toEqual([]);
  });

  it('flags a Linux home folder, never a fixture, a CI machine or part of a URL', () => {
    const home = (name: string): string => ['', 'home', name, 'code'].join('/');
    expect(rules(`cd ${home('someone')}`)).toEqual(['machine path']);
    for (const name of ['emmaw', 'jamesc', 'runner', 'linuxbrew'])
      expect(rules(home(name)), name).toEqual([]);
    expect(rules(`https://example.com${home('someone')}`)).toEqual([]);
  });
});

describe('credential shapes', () => {
  it('flags a full-length token and a key with a body, never a dummy', () => {
    const run = (n: number): string => 'aB3dE6gH9k'.repeat(Math.ceil(n / 10)).slice(0, n);
    expect(rules(`ghp${'_'}${run(36)}`)).toEqual(['secret']);
    expect(rules(`glpat${'-'}${run(20)}`)).toEqual(['secret']);
    const armour = (body: string): string =>
      `-----BEGIN OPENSSH ${'PRIVATE'} KEY-----\n${body}\n-----END`;
    expect(rules(armour(`${run(70)}\n${run(70)}`))).toEqual(['secret']);
    expect(rules(armour('bm90IGEga2V5'))).toEqual([]);
    expect(rules('glpat-abc')).toEqual([]);
  });

  it('flags payment and cloud keys, chat webhooks and a certificate with its key', () => {
    const run = (n: number): string => 'aB3dE6gH9k'.repeat(Math.ceil(n / 10)).slice(0, n);
    const found = [
      `sk${'_live_'}${run(24)}`,
      `AI${'za'}${run(35)}`,
      `https://hooks.slack${'.com/services/'}T0ABC/B0ABC/${run(24)}`,
      `https://discord${'.com/api/webhooks/'}${'1'.repeat(18)}/${run(68)}`,
      `MIIJx${'wIBAzCC'}${run(200)}`,
    ];
    for (const value of found) expect(rules(value), value.slice(0, 12)).toEqual(['secret']);
    expect(rules('sk_live_abc https://hooks.slack.com/services/T0/B0/x')).toEqual([]);
  });
});

describe('starting it', () => {
  it('runs when reached through a link - a check that never starts passes everything', () => {
    const dir = mkdtempSync(join(tmpdir(), 'publish-main-'));
    try {
      const real = fileURLToPath(new URL('../../scripts/publish-check.mjs', import.meta.url));
      symlinkSync(real, join(dir, 'linked.mjs'));
      expect(isMain(pathToFileURL(real).href, join(dir, 'linked.mjs'))).toBe(true);
      expect(isMain(pathToFileURL(real).href, join(dir, 'gone.mjs'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('files', () => {
  let root: string | null = null;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = null;
  });

  it('refuses env and key files, but not the example', () => {
    expect(checkPath('.env')).not.toBeNull();
    expect(checkPath('app/.env.production')).not.toBeNull();
    expect(checkPath('build/AuthKey_X.p8')).not.toBeNull();
    for (const name of ['cert.pfx', '.ssh/id_ed25519', 'x/.netrc', 'release.env'])
      expect(checkPath(name), name).not.toBeNull();
    expect(checkPath('.ssh/id_ed25519.pub')).toBeNull();
    expect(checkPath('.env.example')).toBeNull();
    expect(checkPath('src/main/env-path.ts')).toBeNull();
  });

  it('reads names and contents, of binary files too', () => {
    root = mkdtempSync(join(tmpdir(), 'publish-check-'));
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs/wilson.md'), 'nothing here');
    writeFileSync(join(root, 'a.ts'), '// ask Wilson');
    writeFileSync(join(root, 'icon.png'), Buffer.from('\0Wilson'));
    expect(checkFiles(root, ['docs/wilson.md', 'a.ts', 'icon.png'], denied)).toEqual([
      { path: 'docs/wilson.md', rule: 'name (identity)', line: 1, detail: 'a denied name' },
      { path: 'a.ts', rule: 'identity', line: 1, detail: 'a denied name' },
      { path: 'icon.png', rule: 'identity', line: 1, detail: 'a denied name' },
    ]);
  });
});
