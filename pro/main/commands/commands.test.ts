import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from '@main/ipc-util';

/**
 * `commands:detect` through the real ipcMain handler (the git.test.ts
 * pattern) against a throwaway project folder.
 */

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => unknown>(),
}));

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, payload: unknown) => unknown) => {
      handlers.set(channel, fn);
    },
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

const { registerCommandsIpc } = await import('./commands');

const mainFrame = { url: `${APP_ORIGIN}/index.html` };
const trusted = { senderFrame: mainFrame, sender: { mainFrame } };
const untrusted = { senderFrame: { url: 'https://evil.example' }, sender: { mainFrame: {} } };

const invoke = async (event: unknown, payload?: unknown): Promise<unknown> =>
  handlers.get('commands:detect')!(event, payload);

let dir: string;
let dispose: () => void;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'double0-detect-'));
  dispose = registerCommandsIpc();
});

afterEach(() => {
  dispose();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe('commands:detect', () => {
  /**
   * The device tab's run rows exist only while it is there:
   * asked per scan, so a plan that lapses takes them away on the next one.
   */
  it.skipIf(process.platform === 'win32')(
    'offers an Android run row only while the device tab is there',
    async () => {
      dispose();
      let devices = false;
      dispose = registerCommandsIpc(undefined, { devices: () => devices });
      writeFileSync(join(dir, 'settings.gradle'), "include ':app'");
      writeFileSync(join(dir, 'gradlew'), '');
      mkdirSync(join(dir, 'app'));
      writeFileSync(
        join(dir, 'app', 'build.gradle'),
        `plugins { id 'com.android.application' }\nandroid { defaultConfig { applicationId "com.acme.pipeline" } }`,
      );
      type Res = { groups: { commands: { name: string; device?: unknown }[] }[] };
      const names = async (): Promise<string[]> =>
        ((await invoke(trusted, { root: dir })) as Res).groups.flatMap((g) =>
          g.commands.map((c) => c.name),
        );
      expect(await names()).not.toContain('app (run debug)');
      devices = true;
      const res = (await invoke(trusted, { root: dir })) as Res;
      const run = res.groups.flatMap((g) => g.commands).find((c) => c.name === 'app (run debug)');
      expect(run?.device).toEqual({ platform: 'android', appId: 'com.acme.pipeline' });
    },
  );

  it('lists the scripts and tasks of a real folder', async () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }));
    writeFileSync(join(dir, 'pnpm-lock.yaml'), '');
    mkdirSync(join(dir, '.vscode'));
    writeFileSync(
      join(dir, '.vscode', 'tasks.json'),
      '{ // jsonc\n "tasks": [{ "label": "Lint", "command": "eslint ." },] }',
    );
    const res = (await invoke(trusted, { root: dir })) as {
      groups: { label: string; commands: { command: string }[] }[];
    };
    expect(res.groups.map((g) => [g.label, g.commands.map((c) => c.command)])).toEqual([
      ['package.json', ['pnpm run dev']],
      ['.vscode/tasks.json', ['eslint .']],
    ]);
  });

  it('reads Gradle run configurations from the IDE folder of a real project', async () => {
    // Files, not folders: the run configurations are found by listing files.
    writeFileSync(join(dir, 'settings.gradle'), "include ':app'");
    writeFileSync(join(dir, 'gradlew'), '');
    mkdirSync(join(dir, '.run'));
    writeFileSync(
      join(dir, '.run', 'Unit tests.run.xml'),
      `<component name="ProjectRunConfigurationManager">
        <configuration name="Unit tests" type="GradleRunConfiguration" factoryName="Gradle">
          <ExternalSystemSettings>
            <option name="externalProjectPath" value="$PROJECT_DIR$" />
            <option name="taskNames"><list><option value="test" /></list></option>
          </ExternalSystemSettings>
        </configuration>
      </component>`,
    );
    const res = (await invoke(trusted, { root: dir })) as {
      groups: { label: string; commands: { command: string }[] }[];
    };
    const wrapper = process.platform === 'win32' ? '.\\gradlew.bat' : './gradlew';
    // Windows has no `gradlew.bat` here, so it falls back to `gradle`.
    const gradle = process.platform === 'win32' ? 'gradle' : wrapper;
    expect(res.groups[0]).toMatchObject({ label: 'Run configurations' });
    expect(res.groups[0].commands.map((c) => c.command)).toEqual([`${gradle} test`]);
  });

  it('answers an empty list for a folder that declares nothing', async () => {
    expect(await invoke(trusted, { root: dir })).toEqual({ groups: [] });
    expect(await invoke(trusted, { root: join(dir, 'missing') })).toEqual({ groups: [] });
  });

  it('ignores a manifest too large to be hand-written', async () => {
    const scripts = { dev: 'x'.repeat(1024 * 1024) };
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts }));
    expect(await invoke(trusted, { root: dir })).toEqual({ groups: [] });
  });

  it('refuses an untrusted sender and a bad payload', async () => {
    expect(await invoke(untrusted, { root: dir })).toEqual({
      error: 'Untrusted sender',
      code: 'EACCES',
    });
    for (const payload of [undefined, {}, { root: 'relative/path' }, { root: 42 }, dir]) {
      expect(await invoke(trusted, payload)).toEqual({ error: 'Invalid path', code: 'EINVAL' });
    }
  });

  it('removes its handler on dispose', () => {
    dispose();
    expect(handlers.has('commands:detect')).toBe(false);
    dispose = registerCommandsIpc();
  });
});

describe('commands:detect on a remote host', () => {
  /**
   * A remote runtime over this machine's files plus a record of every path
   * it was asked for: detection must read the HOST's files, POSIX paths,
   * with the host's platform.
   */
  async function remoteOver(root: string, opts: { down?: boolean } = {}) {
    const { localRuntime, setRuntimeResolver } = await import('@main/host-runtime');
    const asked: string[] = [];
    const down = (): never => {
      throw Object.assign(new Error('Host is unreachable'), { code: 'EHOSTDOWN' });
    };
    const fs = {
      ...localRuntime.fs,
      stat: (async (p: string) => {
        asked.push(p);
        if (opts.down) down();
        return localRuntime.fs.stat(p);
      }) as typeof localRuntime.fs.stat,
      readFile: (async (p: string, o: unknown) => {
        asked.push(p);
        if (opts.down) down();
        return localRuntime.fs.readFile(p, o as BufferEncoding);
      }) as typeof localRuntime.fs.readFile,
    };
    const restore = setRuntimeResolver((path) =>
      path?.startsWith(root)
        ? { ...localRuntime, fs, remote: { hostId: 'build-box' } }
        : localRuntime,
    );
    return { asked, restore };
  }

  it("lists a host project's scripts and tasks, read through the host's files", async () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }));
    mkdirSync(join(dir, '.vscode'));
    writeFileSync(
      join(dir, '.vscode', 'tasks.json'),
      JSON.stringify({
        tasks: [{ label: 'Serve', command: 'make serve', windows: { command: 'serve.cmd' } }],
      }),
    );
    dispose();
    dispose = registerCommandsIpc(undefined, { platformFor: () => 'linux' });
    const { asked, restore } = await remoteOver(dir);
    try {
      const res = (await invoke(trusted, { root: dir })) as {
        groups: { label: string; commands: { command: string }[] }[];
      };
      // The host's platform: never the Windows override, npm (not npm.cmd).
      expect(res.groups.map((g) => [g.label, g.commands.map((c) => c.command)])).toEqual([
        ['package.json', ['npm run dev']],
        ['.vscode/tasks.json', ['make serve']],
      ]);
      expect(asked).toContain(`${dir}/package.json`);
    } finally {
      restore();
    }
  });

  it('says the host is unreachable instead of "nothing declared" (the dock keeps its list)', async () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }));
    const { restore } = await remoteOver(dir, { down: true });
    try {
      expect(await invoke(trusted, { root: dir })).toEqual({
        error: 'Host is unreachable',
        code: 'EHOSTDOWN',
      });
    } finally {
      restore();
    }
  });
});
