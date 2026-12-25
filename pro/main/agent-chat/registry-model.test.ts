import { describe, expect, it } from 'vitest';
import {
  archiveKind,
  cmdQuote,
  launchFor,
  parseRegistry,
  platformKey,
  shellQuote,
} from './registry-model';

const SHA = 'a'.repeat(64);

const registry = {
  version: '1.0.0',
  agents: [
    {
      id: 'gemini',
      name: 'Gemini CLI',
      version: '0.62.0',
      description: 'Google',
      repository: 'https://github.com/google-gemini/gemini-cli',
      icon: 'https://cdn.example.com/gemini.svg',
      distribution: { npx: { package: '@google/gemini-cli@0.62.0', args: ['--acp'] } },
    },
    {
      id: 'droid',
      name: 'Factory Droid',
      version: '1',
      distribution: {
        npx: {
          package: 'droid@1',
          args: ['exec'],
          env: { DROID_AUTO_UPDATE: 'false', 'bad key': 'x' },
        },
      },
    },
    {
      id: 'fast',
      name: 'fast-agent',
      version: '1',
      distribution: { uvx: { package: 'fast-agent-acp==0.10.1', args: ['-x'] } },
    },
    {
      id: 'goose',
      name: 'goose',
      version: '1.9.0',
      distribution: {
        binary: {
          'darwin-aarch64': {
            archive: 'https://github.com/block/goose/releases/goose.tar.bz2',
            sha256: SHA,
            cmd: './goose',
            args: ['acp'],
          },
          // Refused: escapes the install folder, plain http.
          'linux-x86_64': { archive: 'https://x/goose.tgz', cmd: '../../bin/sh' },
          'windows-x86_64': { archive: 'http://x/goose.zip', cmd: 'goose.exe' },
        },
      },
    },
    // Refused entries: a shell-injecting package, an invalid id, nothing to run.
    { id: 'evil', name: 'Evil', distribution: { npx: { package: 'x; rm -rf ~' } } },
    { id: 'Bad Id', name: 'Bad', distribution: { npx: { package: 'ok' } } },
    { id: 'empty', name: 'Empty', distribution: {} },
  ],
};

describe('parseRegistry', () => {
  it('keeps valid entries, sorted by name, and drops unsafe or empty ones one by one', () => {
    const agents = parseRegistry(registry);
    expect(agents.map((a) => a.id)).toEqual(['droid', 'fast', 'gemini', 'goose']);
    const goose = agents.find((a) => a.id === 'goose')!;
    expect(Object.keys(goose.binary)).toEqual(['darwin-aarch64']);
    expect(goose.binary['darwin-aarch64'].sha256).toBe(SHA);
    expect(agents.find((a) => a.id === 'gemini')).toMatchObject({
      website: 'https://github.com/google-gemini/gemini-cli',
      icon: 'https://cdn.example.com/gemini.svg',
    });
    expect(agents.find((a) => a.id === 'droid')!.npx!.env).toEqual({ DROID_AUTO_UPDATE: 'false' });
  });

  it('survives garbage', () => {
    expect(parseRegistry(null)).toEqual([]);
    expect(parseRegistry({ agents: 'x' })).toEqual([]);
    expect(parseRegistry({ agents: [null, 1, 'x'] })).toEqual([]);
  });
});

describe('launchFor', () => {
  const agents = parseRegistry(registry);
  const get = (id: string) => agents.find((a) => a.id === id)!;

  it('quotes a package spec that holds shell metacharacters', () => {
    const [agent] = parseRegistry({
      agents: [{ id: 'x', name: 'X', distribution: { npx: { package: 'foo>~/.zshrc' } } }],
    });
    expect(launchFor(agent, null)).toEqual({ kind: 'package', command: "npx -y 'foo>~/.zshrc'" });
  });

  it('runs packages through npx / uvx with env prefixes and quoted args', () => {
    expect(launchFor(get('gemini'), 'darwin-aarch64')).toEqual({
      kind: 'package',
      command: 'npx -y @google/gemini-cli@0.62.0 --acp',
    });
    expect(launchFor(get('droid'), null)).toEqual({
      kind: 'package',
      command: 'DROID_AUTO_UPDATE=false npx -y droid@1 exec',
    });
    expect(launchFor(get('fast'), null)).toEqual({
      kind: 'package',
      command: 'uvx fast-agent-acp==0.10.1 -x',
    });
  });

  it('a binary needs this platform, and runs from its install folder', () => {
    expect(launchFor(get('goose'), 'linux-aarch64')).toEqual({ kind: 'unsupported' });
    expect(launchFor(get('goose'), 'darwin-aarch64')).toMatchObject({
      kind: 'binary',
      command: null,
    });
    expect(launchFor(get('goose'), 'darwin-aarch64', '/data/bin/goose/1.9.0')).toMatchObject({
      kind: 'binary',
      command: '/data/bin/goose/1.9.0/goose acp',
    });
    expect(
      launchFor(get('goose'), 'darwin-aarch64', '/Users/Emma Wilson/Library/double0/bin/goose'),
    ).toMatchObject({ command: "'/Users/Emma Wilson/Library/double0/bin/goose/goose' acp" });
  });
});

describe('helpers', () => {
  it('maps node platform/arch to registry keys', () => {
    expect(platformKey('darwin', 'arm64')).toBe('darwin-aarch64');
    expect(platformKey('linux', 'x64')).toBe('linux-x86_64');
    expect(platformKey('win32', 'arm64')).toBe('windows-aarch64');
    expect(platformKey('freebsd', 'x64')).toBeNull();
  });

  it('quotes for sh only when needed', () => {
    expect(shellQuote('--acp')).toBe('--acp');
    expect(shellQuote("it's here")).toBe(`'it'\\''s here'`);
  });

  it('tells archives from raw binaries', () => {
    expect(archiveKind('https://x/a.zip')).toBe('zip');
    expect(archiveKind('https://x/a.tar.gz')).toBe('tar');
    expect(archiveKind('https://x/a.tbz2')).toBe('tar');
    expect(archiveKind('https://x/agent-darwin-arm64')).toBeNull();
  });
});

describe('Windows commands (cmd.exe)', () => {
  const [droid, , , goose] = parseRegistry(registry);

  it('sets env with set and quotes with double quotes', () => {
    expect(launchFor(droid, 'windows-x86_64')).toEqual({
      kind: 'package',
      command: 'set "DROID_AUTO_UPDATE=false"&& npx -y droid@1 exec',
    });
    expect(cmdQuote('C:\\Program Files\\x')).toBe('"C:\\Program Files\\x"');
    expect(cmdQuote('--acp')).toBe('--acp');
  });

  it('does not offer an entry whose words cmd.exe would act on', () => {
    const [evil] = parseRegistry({
      agents: [
        { id: 'x', name: 'X', distribution: { npx: { package: 'x', env: { A: 'a"& calc &"' } } } },
      ],
    });
    expect(launchFor(evil, 'windows-x86_64')).toEqual({ kind: 'unsupported' });
    // The same entry is fine for sh (quoted).
    expect(launchFor(evil, 'darwin-aarch64').kind).toBe('package');
  });

  it('builds a Windows path for an installed binary', () => {
    const win = parseRegistry({
      agents: [
        {
          id: 'goose',
          name: 'goose',
          distribution: {
            binary: {
              'windows-x86_64': { archive: 'https://x/g.zip', cmd: './goose.exe', args: ['acp'] },
            },
          },
        },
      ],
    })[0];
    expect(launchFor(win, 'windows-x86_64', 'C:\\Users\\Emma Wilson\\bin\\goose')).toMatchObject({
      command: '"C:\\Users\\Emma Wilson\\bin\\goose\\goose.exe" acp',
    });
    void goose;
  });
});
