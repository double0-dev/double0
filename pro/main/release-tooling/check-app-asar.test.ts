import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// The packaged-archive guard (scripts/check-app-asar.mjs): electron-builder's
// pnpm dependency collection silently dropped whole subtrees once, and the
// app crashed on launch with a missing package. This is the check that fails
// the build instead.
import {
  appPtyBinaries,
  extensionFilesProblems,
  isMacArchive,
  missingPackages,
  noticesProblems,
  shippedLeftOut,
  LEFT_OUT,
  packagesInListing,
  platformLicenseDirs,
  repoOnlyEntries,
  resetsCrashPorts,
  runtimeClosure,
  unpackedRemoteDir,
} from '../../../scripts/check-app-asar.mjs';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'asar-check-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A fake installed package: node_modules/<name>/package.json with `deps`. */
function install(dir: string, name: string, deps: Record<string, string> = {}): string {
  return installManifest(dir, name, { dependencies: deps });
}

/** A fake installed package with any manifest fields (peers, optionals, meta). */
function installManifest(dir: string, name: string, manifest: Record<string, unknown>): string {
  const p = join(dir, 'node_modules', name);
  mkdirSync(p, { recursive: true });
  writeFileSync(join(p, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...manifest }));
  return p;
}

describe('repoOnlyEntries', () => {
  // Official builds once packed pro/'s sources, because electron-builder.yml
  // excluded src/ and docs/ by name and pro/ was new.
  it('finds sources, plans, notes and configs packed into an archive', () => {
    expect(
      repoOnlyEntries([
        '/out/main/index.js',
        '/node_modules/react/package.json',
        '/package.json',
        '/pro/CLAUDE.md',
        '/pro/main/hosts/host-manager.ts',
        '/src/main/index.ts',
        '/docs/ARCHITECTURE.md',
        '/.claude/CLAUDE.md',
        '/tsconfig.web.json',
        '/electron-builder.yml',
      ]),
    ).toEqual([
      'pro/CLAUDE.md',
      'pro/main/hosts/host-manager.ts',
      'src/main/index.ts',
      'docs/ARCHITECTURE.md',
      '.claude/CLAUDE.md',
      'tsconfig.web.json',
      'electron-builder.yml',
    ]);
  });

  it('reads a Windows listing too, and lets the bundle and dependencies pass', () => {
    expect(repoOnlyEntries(['\\pro\\docs\\x.md', '\\out\\renderer\\index.html'])).toEqual([
      'pro/docs/x.md',
    ]);
    // An untracked folder or log nobody named: only what ships is allowed.
    expect(repoOnlyEntries(['/.some-tool/notes.md', '/build.log', '/LICENSE', '/patches'])).toEqual(
      ['.some-tool/notes.md', 'build.log'],
    );
    // A dependency's own src/ folder is not the repo's.
    expect(repoOnlyEntries(['/node_modules/zod/src/index.ts'])).toEqual([]);
  });
});

describe('packagesInListing', () => {
  it('reads package names, scoped ones included, and ignores nested files', () => {
    expect(
      packagesInListing([
        '/node_modules/nanostores/package.json',
        '/node_modules/@better-auth/core/package.json',
        '/node_modules/nanostores/index.js',
        '/node_modules/nanostores/node_modules/inner/package.json',
        '/out/main/index.js',
      ]),
    ).toEqual(new Set(['nanostores', '@better-auth/core']));
  });
  it('reads a Windows listing, where the archive paths come back with backslashes', () => {
    expect(
      packagesInListing([
        '\\node_modules\\nanostores\\package.json',
        '\\node_modules\\@better-auth\\core\\package.json',
        '\\node_modules\\nanostores\\node_modules\\inner\\package.json',
        '\\out\\main\\index.js',
      ]),
    ).toEqual(new Set(['nanostores', '@better-auth/core']));
  });
});

describe('runtimeClosure', () => {
  it('follows dependencies edges transitively from the importer, walking up node_modules like Node', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        dependencies: { 'better-auth': '1', electron: '43' },
        devDependencies: { vitest: '4' },
      }),
    );
    const ba = install(root, 'better-auth', { nanostores: '1', jose: '6' });
    install(root, 'nanostores');
    // jose is nested under better-auth only (not hoisted): still found.
    install(ba, 'jose', { 'tiny-dep': '1' });
    install(root, 'tiny-dep');
    install(root, 'vitest');
    const { packages, unresolved } = runtimeClosure(root);
    expect([...packages.keys()].sort()).toEqual(['better-auth', 'jose', 'nanostores', 'tiny-dep']);
    expect(unresolved).toEqual([]);
  });
  it('accepts an npm alias under either its alias or its real name - the archive may store it as the real package', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        dependencies: { 'monaco-editor': 'npm:@codingame/monaco-vscode-editor-api@25.1.2' },
      }),
    );
    install(root, 'monaco-editor');
    const { packages } = runtimeClosure(root);
    expect(packages.get('monaco-editor')).toEqual([
      'monaco-editor',
      '@codingame/monaco-vscode-editor-api',
    ]);
    expect(missingPackages(packages, new Set(['@codingame/monaco-vscode-editor-api']))).toEqual([]);
    expect(missingPackages(packages, new Set(['monaco-editor']))).toEqual([]);
    expect(missingPackages(packages, new Set())).toEqual(['monaco-editor']);
  });
  it('reports a dependency that is not installed instead of silently skipping it', () => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { ghost: '1' } }));
    expect(runtimeClosure(root).unresolved).toEqual(['ghost']);
  });
  it('follows an installed peer that is not marked optional - the importer loads it like a dependency', () => {
    // v0.1.2 launched into ERR_MODULE_NOT_FOUND: @better-auth/core statically
    // imports @opentelemetry/api, which it declares as a peer; pnpm installs
    // peers, electron-builder's collector does not ship them, and the guard
    // used to walk `dependencies` only.
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { core: '1' } }));
    installManifest(root, 'core', { peerDependencies: { otel: '^1' } });
    install(root, 'otel');
    const { packages, unresolved } = runtimeClosure(root);
    expect([...packages.keys()].sort()).toEqual(['core', 'otel']);
    expect(unresolved).toEqual([]);
    expect(missingPackages(packages, new Set(['core']))).toEqual(['otel']);
  });
  it('skips peers marked optional in peerDependenciesMeta, even when installed', () => {
    // drizzle-orm declares every database driver as an optional peer and
    // only imports one from its driver subpath; a dev-tree install of mssql
    // (58 packages) must not become a packaging requirement.
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { orm: '1' } }));
    installManifest(root, 'orm', {
      peerDependencies: { mssql: '^11', pg: '^8' },
      peerDependenciesMeta: { mssql: { optional: true }, pg: { optional: true } },
    });
    install(root, 'mssql', { tedious: '1' });
    install(root, 'tedious');
    expect([...runtimeClosure(root).packages.keys()]).toEqual(['orm']);
  });
  it('skips a required peer or an optional dependency that is not installed, without reporting it', () => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { lib: '1' } }));
    installManifest(root, 'lib', {
      peerDependencies: { absent: '^1' },
      optionalDependencies: { fsevents: '^2' },
    });
    const { packages, unresolved } = runtimeClosure(root);
    expect([...packages.keys()]).toEqual(['lib']);
    expect(unresolved).toEqual([]);
  });
  it('follows an installed optional dependency', () => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { lib: '1' } }));
    installManifest(root, 'lib', { optionalDependencies: { fsevents: '^2' } });
    install(root, 'fsevents');
    expect([...runtimeClosure(root).packages.keys()].sort()).toEqual(['fsevents', 'lib']);
  });
  it("applies the root's pnpm.packageExtensions to a dependency manifest, the way pnpm does", () => {
    // drizzle-orm 1.0.0-beta.20 declares mssql as a peer without the optional
    // flag; package.json corrects it under pnpm.packageExtensions. pnpm never
    // rewrites node_modules/drizzle-orm/package.json, so the guard must read
    // the same correction or a stale install of mssql becomes 58 "missing".
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        dependencies: { orm: '1' },
        pnpm: {
          packageExtensions: {
            'orm@^1': { peerDependenciesMeta: { mssql: { optional: true } } },
          },
        },
      }),
    );
    installManifest(root, 'orm', { peerDependencies: { mssql: '^11', otel: '^1' } });
    install(root, 'mssql');
    install(root, 'otel');
    expect([...runtimeClosure(root).packages.keys()].sort()).toEqual(['orm', 'otel']);
  });
  it('skips a peer that the root satisfies as a devDependency - a build-time tool, never packaged', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { lib: '1' }, devDependencies: { typescript: '5' } }),
    );
    installManifest(root, 'lib', { peerDependencies: { typescript: '>=5' } });
    install(root, 'typescript');
    expect([...runtimeClosure(root).packages.keys()]).toEqual(['lib']);
  });
});

describe('missingPackages', () => {
  it('lists what the archive lacks, sorted', () => {
    expect(missingPackages(new Set(['zod', 'nanostores', 'jose']), new Set(['zod']))).toEqual([
      'jose',
      'nanostores',
    ]);
    expect(missingPackages(new Set(['zod']), new Set(['zod']))).toEqual([]);
  });
});

describe('the host runtime beside the archive', () => {
  // electron-builder once dropped out/main/remote/node_modules from every
  // package; the guard checks the unpacked copy the app actually pushes.
  it('looks where asarUnpack puts out/main/remote', () => {
    expect(unpackedRemoteDir('dist/mac-arm64/double0.app/Contents/Resources/app.asar')).toBe(
      'dist/mac-arm64/double0.app/Contents/Resources/app.asar.unpacked/out/main/remote',
    );
  });
});

describe("the macOS pty build keeps the app's crash ports out of terminals", () => {
  // A shell spawned without the pty patch inherits the app's crash handler, so
  // any program the user runs in a terminal crashes into it and its dump - the
  // user's own app, with their paths - is reported as ours (2026-11-11). The
  // patch is source-only; a prebuilt binary would skip it without a sound.
  const PTY = join(
    'node_modules',
    '@homebridge',
    'node-pty-prebuilt-multiarch',
    'build',
    'Release',
  );

  it('judges only macOS packages', () => {
    expect(isMacArchive('dist/mac-arm64/double0.app/Contents/Resources/app.asar')).toBe(true);
    expect(isMacArchive('dist\\mac\\double0.app\\Contents\\Resources\\app.asar')).toBe(true);
    expect(isMacArchive('dist/win-unpacked/resources/app.asar')).toBe(false);
    expect(isMacArchive('dist/linux-unpacked/resources/app.asar')).toBe(false);
  });

  it('reads the patch off the binary by the call it imports', () => {
    const patched = Buffer.from(
      '\0\0_posix_spawn\0_posix_spawnattr_setexceptionports_np\0_ioctl\0',
    );
    const stock = Buffer.from('\0\0_posix_spawn\0_posix_spawnattr_setsigmask\0_ioctl\0');
    expect(resetsCrashPorts(patched)).toBe(true);
    expect(resetsCrashPorts(stock)).toBe(false);
  });

  it("finds the app's pty.node, never the host runtime's or another platform's prebuild", () => {
    const unpacked = join(root, 'app.asar.unpacked');
    const own = join(unpacked, PTY);
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'pty.node'), 'x');
    const remote = join(unpacked, 'out', 'main', 'remote', PTY);
    mkdirSync(remote, { recursive: true });
    writeFileSync(join(remote, 'pty.node'), 'x');
    const prebuild = join(
      unpacked,
      'node_modules',
      '@homebridge',
      'node-pty-prebuilt-multiarch',
      'prebuilds',
      'linux-x64',
    );
    mkdirSync(prebuild, { recursive: true });
    writeFileSync(join(prebuild, 'pty.node'), 'x');
    expect(appPtyBinaries(unpacked)).toEqual([join(own, 'pty.node')]);
  });

  it('finds nothing in a missing folder, which the check reports as a failure', () => {
    expect(appPtyBinaries(join(root, 'nowhere'))).toEqual([]);
  });
});

describe('noticesProblems', () => {
  // The open-source notices (scripts/third-party-notices.mjs) must cover every
  // package the archive ships in node_modules - MIT, BSD, Apache and MPL ask
  // the binary to carry their text.
  const doc = (packages: { name: string; files?: unknown[] }[]): string =>
    JSON.stringify({
      version: 1,
      packages: packages.map((p) => ({
        version: '1.0.0',
        license: 'MIT',
        files: [{ name: 'LICENSE', text: 0 }],
        ...p,
      })),
      texts: ['MIT'],
    });

  it('passes notices that list every shipped package with a text', () => {
    expect(noticesProblems(doc([{ name: 'conf' }, { name: 'react' }]), new Set(['conf']))).toEqual(
      [],
    );
  });

  it('names a shipped package the notices miss', () => {
    expect(noticesProblems(doc([{ name: 'conf' }]), new Set(['conf', 'tar', 'chownr']))).toEqual([
      'no notice for 2 shipped package(s): chownr tar',
    ]);
  });

  it('counts a package the archive holds under its alias by its real name', () => {
    // monaco-editor is npm:@codingame/monaco-vscode-editor-api: the archive's
    // folder is the alias, the notices name the real package.
    const aliases = new Map([
      ['monaco-editor', ['monaco-editor', '@codingame/monaco-vscode-editor-api']],
    ]);
    const raw = doc([{ name: '@codingame/monaco-vscode-editor-api' }]);
    expect(noticesProblems(raw, new Set(['monaco-editor']), aliases)).toEqual([]);
    expect(noticesProblems(raw, new Set(['monaco-editor']))).toEqual([
      'no notice for 1 shipped package(s): monaco-editor',
    ]);
  });

  it('names a listed package with no licence text', () => {
    expect(noticesProblems(doc([{ name: 'odd', files: [] }]), new Set())).toEqual([
      'no licence text for: odd',
    ]);
  });

  it('refuses a file that is not a notices document, or an empty one', () => {
    expect(noticesProblems('not json', new Set())[0]).toMatch(/not valid JSON/);
    expect(noticesProblems('{"version":2}', new Set())[0]).toMatch(/not a notices document/);
    expect(noticesProblems(doc([]), new Set())[0]).toMatch(/lists no package/);
  });
});

describe('platformLicenseDirs', () => {
  it('looks beside the archive on macOS and next to the executable elsewhere', () => {
    expect(platformLicenseDirs('/d/mac-arm64/double0.app/Contents/Resources/app.asar')).toEqual([
      '/d/mac-arm64/double0.app/Contents/Resources',
    ]);
    expect(platformLicenseDirs('/d/linux-unpacked/resources/app.asar')).toEqual([
      '/d/linux-unpacked',
    ]);
  });
});

describe('shippedLeftOut', () => {
  // jschardet (LGPL-2.1) never runs in the app and is excluded from the
  // archive (electron-builder `files`); if the exclusion stops working, its
  // licence ships again - the guard says so instead of passing.
  it('leaves jschardet out on purpose', () => {
    expect(LEFT_OUT).toContain('jschardet');
  });

  it('names a left-out package the archive holds anyway, and nothing otherwise', () => {
    expect(shippedLeftOut(new Set(['react', 'jschardet']))).toEqual(['jschardet']);
    expect(shippedLeftOut(new Set(['react']))).toEqual([]);
  });
});

describe('the files shipped beside main', () => {
  // The device tab's helper sources and Android server ship unpacked with a
  // manifest of sha256s (pro/scripts/build.mjs › mainPlugins): a package that
  // dropped one, or carries a changed server, must fail before it ships.
  const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
  const make = (files: Record<string, string>, manifest = files): string => {
    const dir = join(root, 'device');
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(join(dir, rel, '..'), { recursive: true });
      writeFileSync(join(dir, rel), body);
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'files.json'),
      JSON.stringify({
        files: Object.fromEntries(Object.entries(manifest).map(([k, v]) => [k, sha(v)])),
      }),
    );
    return dir;
  };

  it('passes when every listed file is there and unchanged', () => {
    expect(
      extensionFilesProblems(make({ 'ios-helper/build.sh': 'x', 'scrcpy/s.jar': 'jar' })),
    ).toEqual([]);
  });

  it('names a missing manifest, a missing file and a changed one', () => {
    expect(extensionFilesProblems(join(root, 'nothing'))).toEqual(['missing files.json']);
    const dir = make({ 'a.sh': 'x' }, { 'a.sh': 'x', 'b.jar': 'y' });
    expect(extensionFilesProblems(dir)).toEqual(['missing b.jar']);
    writeFileSync(join(dir, 'a.sh'), 'changed');
    expect(extensionFilesProblems(dir)).toEqual([
      'a.sh does not match its sha256',
      'missing b.jar',
    ]);
  });

  it('refuses an empty manifest', () => {
    expect(extensionFilesProblems(make({}))).toEqual(['files.json lists no files']);
  });
});
