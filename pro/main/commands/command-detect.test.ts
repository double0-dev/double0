import { describe, expect, it } from 'vitest';
import {
  detectCommands,
  expandWorkspaceGlobs,
  packageRunner,
  parseVscodeTasks,
  pnpmWorkspaceGlobs,
  scriptCommand,
  shellWord,
  stripJsonc,
  substituteTaskVars,
} from './command-detect';
import { memFs } from './detect-fs.test-support';

const ROOT = '/work/production-pipeline';
const pkg = (o: object): string => JSON.stringify(o);

describe('package manager and command lines', () => {
  it('prefers the packageManager field over the lockfile', async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: pkg({ packageManager: 'yarn@4.1.0', scripts: { dev: 'vite' } }),
      [`${ROOT}/pnpm-lock.yaml`]: '',
    });
    const [group] = await detectCommands(ROOT, fs);
    expect(group.runner).toBe('yarn');
    expect(group.commands[0].command).toBe('yarn run dev');
  });

  it('reads the manager off the lockfile, npm when there is none', async () => {
    const pnpm = memFs({
      [`${ROOT}/package.json`]: pkg({ scripts: { dev: 'vite' } }),
      [`${ROOT}/pnpm-lock.yaml`]: '',
    });
    expect((await detectCommands(ROOT, pnpm))[0].commands[0].command).toBe('pnpm run dev');
    const bare = memFs({ [`${ROOT}/package.json`]: pkg({ scripts: { dev: 'vite' } }) });
    expect((await detectCommands(ROOT, bare))[0].commands[0].command).toBe('npm run dev');
  });

  it('quotes a script name the shell would split or expand', () => {
    expect(shellWord('test:unit')).toBe('test:unit');
    expect(shellWord('build all')).toBe(`'build all'`);
    expect(shellWord(`it's`)).toBe(`'it'\\''s'`);
    expect(scriptCommand('pnpm', 'lint;rm')).toBe(`pnpm run 'lint;rm'`);
  });

  it('runs a workspace package through each manager’s filter', () => {
    const web = { dir: 'packages/web', name: '@acme/web' };
    expect(scriptCommand(packageRunner('pnpm', web), 'dev')).toBe(
      'pnpm --filter @acme/web run dev',
    );
    expect(scriptCommand(packageRunner('yarn', web), 'dev')).toBe(
      'yarn workspace @acme/web run dev',
    );
    expect(scriptCommand(packageRunner('npm', web), 'dev')).toBe('npm -w packages/web run dev');
    // bun's filter takes the script with no `run`.
    expect(scriptCommand(packageRunner('bun', web), 'dev')).toBe('bun --filter @acme/web dev');
    // A package with no name is filtered by its folder.
    expect(packageRunner('pnpm', { dir: 'tools/x' })).toBe('pnpm --filter ./tools/x');
  });
});

describe('package.json scripts', () => {
  it('lists the root’s scripts in file order with what each runs', async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: pkg({ scripts: { dev: 'vite', build: 'tsc -b && vite build' } }),
    });
    const groups = await detectCommands(ROOT, fs);
    expect(groups).toEqual([
      {
        id: 'package:.',
        kind: 'package',
        label: 'package.json',
        runner: 'npm',
        commands: [
          { key: 'package:.:dev', name: 'dev', command: 'npm run dev', detail: 'vite' },
          {
            key: 'package:.:build',
            name: 'build',
            command: 'npm run build',
            detail: 'tsc -b && vite build',
          },
        ],
      },
    ]);
  });

  it('skips non-string scripts and a broken package.json', async () => {
    const odd = memFs({ [`${ROOT}/package.json`]: pkg({ scripts: { dev: 'vite', bad: 3 } }) });
    expect((await detectCommands(ROOT, odd))[0].commands.map((c) => c.name)).toEqual(['dev']);
    const broken = memFs({ [`${ROOT}/package.json`]: '{ "scripts": ' });
    expect(await detectCommands(ROOT, broken)).toEqual([]);
  });

  it('lists every workspace package with scripts, after the root', async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: pkg({ scripts: { dev: 'turbo dev' } }),
      [`${ROOT}/pnpm-lock.yaml`]: '',
      [`${ROOT}/pnpm-workspace.yaml`]: "packages:\n  - 'packages/*'\n  - apps/api\n",
      [`${ROOT}/packages/web/package.json`]: pkg({ name: 'web', scripts: { dev: 'next dev' } }),
      [`${ROOT}/packages/ui/package.json`]: pkg({ name: 'ui' }),
      [`${ROOT}/apps/api/package.json`]: pkg({ name: 'api', scripts: { start: 'node .' } }),
    });
    const groups = await detectCommands(ROOT, fs);
    expect(groups.map((g) => [g.label, g.runner])).toEqual([
      ['package.json', 'pnpm'],
      // ui has no scripts - no empty group.
      ['apps/api', 'pnpm --filter api'],
      ['packages/web', 'pnpm --filter web'],
    ]);
    expect(groups[2].commands[0]).toEqual({
      key: 'package:packages/web:dev',
      name: 'dev',
      command: 'pnpm --filter web run dev',
      detail: 'next dev',
    });
  });

  it('reads the workspaces field in both its forms', async () => {
    for (const workspaces of [['packages/*'], { packages: ['packages/*'] }]) {
      const fs = memFs({
        [`${ROOT}/package.json`]: pkg({ workspaces }),
        [`${ROOT}/packages/web/package.json`]: pkg({ name: 'web', scripts: { dev: 'vite' } }),
      });
      expect((await detectCommands(ROOT, fs)).map((g) => g.label)).toEqual(['packages/web']);
    }
  });
});

describe('workspace globs', () => {
  const fs = memFs({
    [`${ROOT}/packages/a/package.json`]: '',
    [`${ROOT}/packages/b/package.json`]: '',
    [`${ROOT}/packages/b/nested/c/package.json`]: '',
    [`${ROOT}/packages/node_modules/x/package.json`]: '',
    [`${ROOT}/packages/.cache/package.json`]: '',
  });

  it('expands *, ** and drops ! matches, never entering node_modules or dot folders', async () => {
    expect(await expandWorkspaceGlobs(ROOT, ['packages/*'], fs)).toEqual([
      'packages/a',
      'packages/b',
    ]);
    expect(await expandWorkspaceGlobs(ROOT, ['packages/**'], fs)).toContain('packages/b/nested/c');
    expect(await expandWorkspaceGlobs(ROOT, ['packages/*', '!packages/b'], fs)).toEqual([
      'packages/a',
    ]);
  });

  it('refuses a glob that climbs out of the folder', async () => {
    expect(await expandWorkspaceGlobs(ROOT, ['../other/*'], fs)).toEqual([]);
  });

  it('reads the plain list form of pnpm-workspace.yaml', () => {
    const yaml = [
      '# monorepo',
      'packages:',
      "  - 'packages/*'",
      '  - "apps/**" # every app',
      '  - tools/cli',
      'catalog:',
      '  - not-a-package',
    ].join('\n');
    expect(pnpmWorkspaceGlobs(yaml)).toEqual(['packages/*', 'apps/**', 'tools/cli']);
  });
});

describe('.vscode/tasks.json', () => {
  const tasks = (list: object[]): string => JSON.stringify({ version: '2.0.0', tasks: list });

  it('reads JSONC: comments and trailing commas, never inside strings', () => {
    const text = `{
      // a comment
      "tasks": [ /* block */ { "label": "Echo", "command": "echo http://a//b", }, ],
    }`;
    expect(JSON.parse(stripJsonc(text))).toEqual({
      tasks: [{ label: 'Echo', command: 'echo http://a//b' }],
    });
  });

  it('builds the command line from command and args', () => {
    const out = parseVscodeTasks(
      tasks([
        {
          label: 'Start API',
          type: 'shell',
          command: 'docker',
          args: ['compose', 'up', 'api server'],
        },
      ]),
      ROOT,
      'pnpm',
      'darwin',
    );
    expect(out).toEqual([
      {
        key: 'vscode:Start API',
        name: 'Start API',
        command: `docker compose up 'api server'`,
        detail: `docker compose up 'api server'`,
      },
    ]);
  });

  it('applies the platform override for this OS', () => {
    const text = tasks([{ label: 'Open', command: 'xdg-open .', osx: { command: 'open .' } }]);
    expect(parseVscodeTasks(text, ROOT, 'npm', 'darwin')[0].command).toBe('open .');
    expect(parseVscodeTasks(text, ROOT, 'npm', 'linux')[0].command).toBe('xdg-open .');
  });

  it('runs an npm task through the project’s package manager', () => {
    const out = parseVscodeTasks(
      tasks([
        { type: 'npm', script: 'dev' },
        { type: 'npm', script: 'build', path: 'packages/web/', label: 'Build web' },
      ]),
      ROOT,
      'pnpm',
      'darwin',
    );
    expect(out.map((t) => [t.name, t.command])).toEqual([
      ['npm: dev', 'pnpm run dev'],
      ['Build web', 'pnpm --filter ./packages/web run build'],
    ]);
  });

  it('fills workspace variables and runs in the task’s cwd', () => {
    const out = parseVscodeTasks(
      tasks([
        {
          label: 'Seed',
          command: 'node ${workspaceFolder}/scripts/seed.js',
          options: { cwd: '${workspaceFolder}/db' },
        },
      ]),
      ROOT,
      'npm',
      'darwin',
    );
    expect(out[0].command).toBe(`cd db && node ${ROOT}/scripts/seed.js`);
  });

  it('reads a Windows task folder as a Windows path and quotes for cmd.exe', () => {
    // `${workspaceFolder}` fills in `C:\…`, which a `/`-only check joined onto
    // the root a second time; single quotes mean nothing to cmd.exe.
    const root = 'C:\\work\\production-pipeline';
    const out = parseVscodeTasks(
      tasks([
        { label: 'Seed', command: 'node seed.js', options: { cwd: '${workspaceFolder}\\db' } },
        { label: 'Docs', command: 'node build.js', options: { cwd: 'my docs' } },
      ]),
      root,
      'npm',
      'win32',
    );
    expect(out.map((t) => t.command)).toEqual([
      'cd db && node seed.js',
      'cd "my docs" && node build.js',
    ]);
  });

  it('never offers a Windows task whose folder or argument the shell would expand', () => {
    // Inside double quotes cmd.exe still expands %VAR% and PowerShell $name:
    // `cd "my $docs"` landed in `my ` (review, 2026-10-29).
    const root = 'C:\\work\\production-pipeline';
    const out = parseVscodeTasks(
      tasks([
        { label: 'Dollar', command: 'node a.js', options: { cwd: 'my $docs' } },
        { label: 'Percent', command: 'node a.js', options: { cwd: 'build %TEMP%' } },
        { label: 'Arg', command: 'node', args: ['a b`c'] },
        { label: 'Fine', command: 'node', args: ['my file.js'] },
      ]),
      root,
      'npm',
      'win32',
    );
    expect(out.map((t) => t.command)).toEqual(['node "my file.js"']);
  });

  it('changes drive for a Windows task folder outside the project', () => {
    // `cd D:\…` keeps cmd.exe on C:; pushd moves it, in PowerShell too.
    const root = 'C:\\work\\production-pipeline';
    const out = parseVscodeTasks(
      tasks([{ label: 'Other', command: 'make', options: { cwd: 'D:\\tools\\build' } }]),
      root,
      'npm',
      'win32',
    );
    expect(out.map((t) => t.command)).toEqual(['pushd D:\\tools\\build && make']);
  });
  it('leaves out tasks it cannot run: chains, hidden ones, editor-only variables', () => {
    const out = parseVscodeTasks(
      tasks([
        { label: 'All', dependsOn: ['A', 'B'] },
        { label: 'Hidden', command: 'true', hide: true },
        { label: 'Current file', command: 'node ${file}' },
        { label: 'Ask', command: 'deploy ${input:target}' },
        { command: 'no label' },
        { label: 'Kept', command: 'make' },
      ]),
      ROOT,
      'npm',
      'darwin',
    );
    expect(out.map((t) => t.name)).toEqual(['Kept']);
  });

  it('keeps $VAR for ${env:VAR} so the shell expands it', () => {
    expect(substituteTaskVars('echo ${env:HOME} ${workspaceFolderBasename}', ROOT)).toBe(
      'echo $HOME production-pipeline',
    );
  });

  it('lists the tasks after the package groups', async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: pkg({ scripts: { dev: 'vite' } }),
      [`${ROOT}/.vscode/tasks.json`]: tasks([{ label: 'Lint', command: 'eslint .' }]),
    });
    expect((await detectCommands(ROOT, fs)).map((g) => [g.kind, g.label])).toEqual([
      ['package', 'package.json'],
      ['vscode', '.vscode/tasks.json'],
    ]);
  });
});

describe('detectCommands with a host path grammar', () => {
  it('joins every path it reads with the path module it is given - a host is POSIX on any client', async () => {
    const asked: string[] = [];
    const files: Record<string, string> = {
      '/home/emmaw/acme/package.json': JSON.stringify({
        scripts: { dev: 'vite' },
        workspaces: ['packages/*'],
      }),
      '/home/emmaw/acme/packages/web/package.json': JSON.stringify({
        name: 'web',
        scripts: { build: 'tsc' },
      }),
    };
    const fs = {
      readText: async (p: string) => {
        asked.push(p);
        return files[p] ?? null;
      },
      listDirs: async (p: string) => {
        asked.push(p);
        return p === '/home/emmaw/acme/packages'
          ? ['web']
          : p === '/home/emmaw/acme'
            ? ['packages']
            : [];
      },
      listFiles: async (p: string) => {
        asked.push(p);
        return [];
      },
      exists: async (p: string) => {
        asked.push(p);
        return false;
      },
    };
    // A Windows client must still read `/home/emmaw/acme/package.json`, never
    // `\home\emmaw\acme\package.json`: the posix module is passed in.
    const { posix } = await import('node:path');
    const groups = await detectCommands('/home/emmaw/acme', fs, 'linux', posix);
    expect(groups.map((g) => g.commands.map((c) => c.command))).toEqual([
      ['npm run dev'],
      ['npm -w packages/web run build'],
    ]);
    expect(asked.every((p) => !p.includes('\\'))).toBe(true);
    expect(asked).toContain('/home/emmaw/acme/packages/web/package.json');
    // And the module given is the one used (win32 here would split on `\\`).
    asked.length = 0;
    const { win32 } = await import('node:path');
    await detectCommands('/home/emmaw/acme', fs, 'linux', win32);
    expect(asked.some((p) => p.includes('\\'))).toBe(true);
  });
});
