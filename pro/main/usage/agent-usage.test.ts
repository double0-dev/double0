import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from '@main/ipc-util';
import type { IpcRegistrar } from '@main/pro-ipc';
import { USAGE_CAPTURE_HEADER, msysPath, type UsageSnapshot } from './agent-usage-model';

/**
 * The fake `claude` / `codex` below are POSIX `sh` scripts, which Windows
 * cannot spawn: the tests that ask them run on macOS / Linux only.
 */
const fakeCli = it.skipIf(process.platform === 'win32');

/**
 * agent-usage.ts turns the capture files agents write into accounts and a
 * pty → account map. Electron is stubbed; the captures folder, the status line
 * tables and the accounts file are real files in a temp dir, and the two CLIs
 * are fake binaries that answer like the real ones.
 */

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));

const handlers = new Map<string, (event: unknown, payload?: unknown) => unknown>();

vi.mock('electron', () => ({
  app: { getPath: () => '/nonexistent-user-data', getVersion: () => '0.3.0' },
}));

// The feature's registrar (agent-usage.ts takes it, never ipcMain itself).
const ipc = {
  handle: (channel: string, fn: (event: unknown, payload?: unknown) => unknown) => {
    handlers.set(channel, fn);
  },
  removeHandler: (channel: string) => {
    handlers.delete(channel);
  },
} as unknown as IpcRegistrar;

// The login-shell PATH probe would run the developer's real shell.
vi.mock('@main/user-path', () => ({
  resolveUserPath: async () => '/usr/bin:/bin',
  findOnPath: async () => null,
}));

const { registerAgentUsageIpc, prepareUsageCapture, forgetUsageCapture } =
  await import('./agent-usage');
type HostUsageSource = import('./agent-usage').HostUsageSource;

const mainFrame = { url: `${APP_ORIGIN}/index.html` };
const trusted = { senderFrame: mainFrame, sender: { mainFrame, id: 1 } };
const untrusted = { senderFrame: { url: 'https://evil.example' }, sender: { mainFrame: {} } };

let root: string;
let home: string;
let bin: string;
let dispose: (() => void) | null = null;
const sent: UsageSnapshot[] = [];
const window = {
  isDestroyed: () => false,
  webContents: {
    send: (channel: string, snap: UsageSnapshot) => channel === 'usage:changed' && sent.push(snap),
  },
};

function register(overrides: { codex?: boolean; claude?: boolean } = {}): void {
  dispose = registerAgentUsageIpc({
    ipc,
    windows: () => [window as never],
    root: join(root, 'agent-usage'),
    home,
    timers: false,
    findBinary: async (name) => {
      if (name === 'codex' && overrides.codex === false) return null;
      if (name === 'claude' && overrides.claude === false) return null;
      return join(bin, name);
    },
  });
}

const get = async (event: unknown = trusted): Promise<UsageSnapshot | null> =>
  (await handlers.get('usage:get')!(event)) as UsageSnapshot | null;
const refresh = async (force = false, event: unknown = trusted): Promise<UsageSnapshot | null> =>
  (await handlers.get('usage:refresh')!(event, { force })) as UsageSnapshot | null;

const captures = (): string => join(root, 'agent-usage', 'captures');

/** Write a capture the way the scripts do, dated `mtime` (epoch ms). */
function capture(ptyId: string, lines: string, mtime = Date.now()): string {
  mkdirSync(captures(), { recursive: true });
  const file = join(captures(), `${encodeURIComponent(ptyId)}.usage`);
  writeFileSync(file, `${USAGE_CAPTURE_HEADER}\n${lines}`);
  utimesSync(file, mtime / 1000, mtime / 1000);
  return file;
}

/** How many times each fake CLI was started. */
const calls = (log: 'claude-calls' | 'codex-home'): number =>
  existsSync(join(root, log)) ? readFileSync(join(root, log), 'utf8').split('\n').length - 1 : 0;

/** A whole second in the past: utimes and mtimeMs agree on it exactly. */
const past = (secondsAgo: number): number => (Math.floor(Date.now() / 1000) - secondsAgo) * 1000;

const claudeStatus = (five: number, week: number): string =>
  JSON.stringify({
    rate_limits: {
      five_hour: { used_percentage: five, resets_at: 1_900_000_000 },
      seven_day: { used_percentage: week, resets_at: 1_900_500_000 },
    },
  });

beforeEach(() => {
  // Tests often run inside a Claude session, whose own config dir would join
  // the candidates.
  vi.stubEnv('CLAUDE_CONFIG_DIR', '');
  vi.stubEnv('CODEX_HOME', '');
  root = mkdtempSync(join(tmpdir(), 'double0-usage-'));
  home = join(root, 'home');
  bin = join(root, 'bin');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, '.claude-work'), { recursive: true });
  mkdirSync(join(home, '.codex'), { recursive: true });
  mkdirSync(bin);
  // `claude auth status --json`: logs which CLAUDE_CONFIG_DIR it was asked with.
  writeFileSync(
    join(bin, 'claude'),
    `#!/bin/sh\nprintf '%s\\n' "\${CLAUDE_CONFIG_DIR-unset}" >> '${root}/claude-calls'\n` +
      `if [ -n "\${FAKE_CLAUDE_SIGNED_OUT:-}" ]; then printf '{"loggedIn":false}'; exit 1; fi\n` +
      `printf '{"loggedIn":true,"email":"emmaw@example.com","subscriptionType":"max"}'\n`,
    { mode: 0o755 },
  );
  // `codex app-server`: answers the handshake and the two reads, one JSON line
  // each; logs which CODEX_HOME it was started with, one line per start.
  writeFileSync(
    join(bin, 'codex'),
    `#!/bin/sh\n[ "$1" = app-server ] || exit 2\nprintf '%s\\n' "\${CODEX_HOME-unset}" >> '${root}/codex-home'\n` +
      `while IFS= read -r line; do\n  case "$line" in\n` +
      `    *'"method":"initialize"'*) printf '{"id":0,"result":{"userAgent":"fake"}}\\n' ;;\n` +
      `    *'"method":"account/read"'*) if [ -n "\${FAKE_CODEX_SIGNED_OUT:-}" ]; then printf '{"id":1,"result":{"account":null,"requiresOpenaiAuth":true}}\\n'; else printf '{"id":1,"result":{"account":{"type":"chatgpt","email":"jamesc@example.com","planType":"plus"},"requiresOpenaiAuth":true}}\\n'; fi ;;\n` +
      `    *'"method":"account/rateLimits/read"'*) printf '{"method":"account/rateLimits/updated","params":{}}\\n{"id":2,"result":{"rateLimits":{"limitId":"codex","primary":{"usedPercent":18,"windowDurationMins":300,"resetsAt":1900000000},"secondary":{"usedPercent":74,"windowDurationMins":10080,"resetsAt":1900500000}}}}\\n' ;;\n` +
      `  esac\ndone\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({ statusLine: { command: 'default-line' } }),
  );
  writeFileSync(
    join(home, '.claude-work', 'settings.json'),
    JSON.stringify({ statusLine: { type: 'command', command: 'work-line' } }),
  );
  sent.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
  dispose?.();
  dispose = null;
  rmSync(root, { recursive: true, force: true });
});

describe('usage IPC', () => {
  it('answers only the app renderer', async () => {
    register();
    expect(await get(untrusted)).toBeNull();
    expect(await refresh(true, untrusted)).toBeNull();
    expect(await get()).toEqual({ accounts: [], ptys: {} });
  });

  it('turns a Claude capture into an account with its windows and maps the pty to it', async () => {
    register();
    const at = Math.floor(Date.now() / 1000) * 1000 - 5_000;
    capture(
      'conversation:abc',
      `claude\n${home}/.claude-work\n/work/acme\n${claudeStatus(42, 61)}`,
      at,
    );
    const snap = await refresh();
    expect(snap?.ptys).toEqual({ 'conversation:abc': `claude:${home}/.claude-work` });
    expect(snap?.accounts).toHaveLength(1);
    expect(snap?.accounts[0]).toMatchObject({
      provider: 'claude',
      dir: `${home}/.claude-work`,
      explicitDir: true,
      label: 'work',
      updatedAt: at,
      windows: [
        { id: 'five_hour', usedPercent: 42, resetsAt: 1_900_000_000_000 },
        { id: 'seven_day', usedPercent: 61, resetsAt: 1_900_500_000_000 },
      ],
    });
    // Every change reaches the windows as a whole snapshot.
    expect(sent.at(-1)?.ptys).toEqual(snap?.ptys);
  });

  fakeCli(
    "fills in a Claude account's email and plan, asking with its config dir as the agent had it",
    async () => {
      register();
      capture('tab-1', `claude\n${home}/.claude-work\n/w\n{}`);
      capture('tab-2', `claude\n\n/w\n{}`);
      await refresh();
      await vi.waitFor(() =>
        expect(readFileSync(join(root, 'claude-calls'), 'utf8').split('\n')).toHaveLength(3),
      );
      // The unset default must be asked UNSET: an explicit CLAUDE_CONFIG_DIR is a
      // different keychain login even when it names ~/.claude.
      expect(readFileSync(join(root, 'claude-calls'), 'utf8').split('\n').sort()).toEqual(
        ['', `${home}/.claude-work`, 'unset'].sort(),
      );
      await vi.waitFor(async () =>
        expect(
          (await get())?.accounts.every((a) => a.email === 'emmaw@example.com' && a.plan === 'Max'),
        ).toBe(true),
      );
    },
  );

  it('keeps the last numbers when a status line carries no rate limits yet', async () => {
    // Absent before the session's first API response - not a reset to zero.
    register();
    capture('tab', `claude\n\n/w\n${claudeStatus(42, 61)}`, Date.now() - 10_000);
    await refresh();
    capture('tab', `claude\n\n/w\n{"model":{}}`, Date.now());
    const snap = await refresh();
    expect(snap?.accounts[0].windows.map((w) => w.usedPercent)).toEqual([42, 61]);
  });

  it('never lets an older capture overwrite newer numbers', async () => {
    register();
    capture('tab-new', `claude\n\n/w\n${claudeStatus(80, 90)}`, Date.now() - 1_000);
    await refresh();
    // A capture left behind by an earlier run (older mtime) is read later.
    capture('tab-old', `claude\n\n/w\n${claudeStatus(5, 6)}`, Date.now() - 60_000);
    const snap = await refresh();
    expect(snap?.accounts[0].windows.map((w) => w.usedPercent)).toEqual([80, 90]);
    expect(Object.keys(snap?.ptys ?? {}).sort()).toEqual(['tab-new', 'tab-old']);
  });

  fakeCli('asks the Codex app server for a Codex tab: email, plan and both windows', async () => {
    register();
    capture('codex-tab', `codex\n\n/w\n`);
    const snap = await refresh();
    const codex = snap?.accounts.find((a) => a.provider === 'codex');
    expect(codex).toMatchObject({
      label: 'default',
      email: 'jamesc@example.com',
      plan: 'Plus',
      error: null,
      windows: [
        { id: 'primary', label: '5h window', usedPercent: 18 },
        { id: 'secondary', label: 'Weekly', usedPercent: 74 },
      ],
    });
    // Asked for the default home with CODEX_HOME unset, like the tab ran it.
    expect(readFileSync(join(root, 'codex-home'), 'utf8')).toBe('unset\n');
  });

  it('says so when the Codex CLI cannot be found', async () => {
    register({ codex: false });
    capture('codex-tab', `codex\n${home}/.codex\n/w\n`);
    const snap = await refresh(true);
    expect(snap?.accounts[0]).toMatchObject({ provider: 'codex', error: 'Codex CLI not found' });
  });

  it('drops a pty from the map once its capture is forgotten', async () => {
    register();
    capture('tab', `claude\n\n/w\n${claudeStatus(1, 2)}`);
    expect(Object.keys((await refresh())?.ptys ?? {})).toEqual(['tab']);
    forgetUsageCapture('tab');
    const snap = await refresh();
    expect(snap?.ptys).toEqual({});
    // The account and its last numbers stay: the popover still shows them.
    expect(snap?.accounts).toHaveLength(1);
  });

  it('broadcasts a capture that brings news, never a status line repaint', async () => {
    // Claude re-runs the status line on every repaint - every second with a
    // clock - and each run used to rewrite accounts.json and push to every window.
    register({ claude: false });
    const status = (five: number, apiMs: number, wallMs: number): string =>
      JSON.stringify({
        rate_limits: { five_hour: { used_percentage: five, resets_at: 1_900_000_000 } },
        cost: { total_api_duration_ms: apiMs, total_duration_ms: wallMs },
      });
    const t = past(60);
    capture('tab', `claude\n\n/w\n${status(42, 8_000, 10_000)}`, t);
    await refresh();
    const pushes = sent.length;
    expect(pushes).toBeGreaterThan(0);
    // The same Claude repainting: its wall clock moved, the API was not called.
    capture('tab', `claude\n\n/w\n${status(42, 8_000, 11_000)}`, t + 1_000);
    expect((await refresh())?.accounts[0].updatedAt).toBe(t);
    expect(sent).toHaveLength(pushes);
    // A new API response is news even when the numbers held.
    capture('tab', `claude\n\n/w\n${status(42, 9_000, 12_000)}`, t + 2_000);
    expect((await refresh())?.accounts[0].updatedAt).toBe(t + 2_000);
    expect(sent).toHaveLength(pushes + 1);
  });

  it("never lets an idle tab's repaints put its old numbers back over a busier tab's", async () => {
    // Each Claude reports the limits of ITS OWN last API response, so an idle
    // tab repaints hours-old numbers under a fresh mtime.
    register({ claude: false });
    const status = (five: number, apiMs: number, wallMs: number): string =>
      JSON.stringify({
        rate_limits: { five_hour: { used_percentage: five, resets_at: 1_900_000_000 } },
        cost: { total_api_duration_ms: apiMs, total_duration_ms: wallMs },
      });
    const t = past(60);
    capture('idle', `claude\n\n/w\n${status(5, 1_000, 1_000)}`, t);
    await refresh();
    capture('busy', `claude\n\n/w\n${status(80, 9_000, 9_000)}`, t + 1_000);
    expect((await refresh())?.accounts[0].windows.map((w) => w.usedPercent)).toEqual([80]);
    capture('idle', `claude\n\n/w\n${status(5, 1_000, 5_000)}`, t + 2_000);
    expect((await refresh())?.accounts[0].windows.map((w) => w.usedPercent)).toEqual([80]);
  });

  fakeCli(
    'keeps an explicit CLAUDE_CONFIG_DIR=~/.claude apart from the unset default, each asked as it ran',
    async () => {
      // Claude names its keychain entry after the variable: two logins, one folder.
      register();
      capture('set', `claude\n${home}/.claude\n/w\n{}`);
      capture('unset', `claude\n\n/w\n{}`);
      const snap = await refresh();
      expect(snap?.accounts.map((a) => [a.label, a.explicitDir])).toEqual([
        ['default', false],
        ['~/.claude', true],
      ]);
      expect(snap?.ptys.set).not.toBe(snap?.ptys.unset);
      await vi.waitFor(() => expect(calls('claude-calls')).toBe(2));
      expect(readFileSync(join(root, 'claude-calls'), 'utf8').split('\n').sort()).toEqual(
        ['', `${home}/.claude`, 'unset'].sort(),
      );
    },
  );

  fakeCli(
    'asks a Codex that never answers at most once a minute, unless the refresh is forced',
    async () => {
      // Throttled on the last answer, a signed-out Codex was asked - one app
      // server spawned - on every popover open.
      vi.stubEnv('FAKE_CODEX_SIGNED_OUT', '1');
      register();
      capture('codex-tab', `codex\n\n/w\n`);
      expect((await refresh())?.accounts[0].error).toBe('Not signed in to Codex');
      await refresh();
      expect(calls('codex-home')).toBe(1);
      await refresh(true);
      expect(calls('codex-home')).toBe(2);
    },
  );

  fakeCli(
    "asks again for a Claude account's email at most once a minute while it has none",
    async () => {
      // An API-key login never has one; every popover open re-ran `claude auth status`.
      vi.stubEnv('FAKE_CLAUDE_SIGNED_OUT', '1');
      register();
      capture('tab', `claude\n${home}/.claude-work\n/w\n{}`);
      await refresh();
      expect(calls('claude-calls')).toBe(1);
      await refresh();
      expect(calls('claude-calls')).toBe(1);
      await refresh(true);
      expect(calls('claude-calls')).toBe(2);
    },
  );

  fakeCli('refreshes unforced for anything but { force: true }', async () => {
    register();
    capture('codex-tab', `codex\n\n/w\n`);
    await refresh();
    expect(calls('codex-home')).toBe(1);
    for (const payload of [{ force: 'yes' }, { force: 1 }, 'force', [true], null, undefined]) {
      expect(await handlers.get('usage:refresh')!(trusted, payload)).not.toBeNull();
    }
    expect(calls('codex-home')).toBe(1);
    await handlers.get('usage:refresh')!(trusted, { force: true });
    expect(calls('codex-home')).toBe(2);
  });

  it("drops a Codex tab's account once that Codex exits, judging a new one by its own pid", async () => {
    // Back at the shell prompt the tab runs no agent; the item must not keep
    // naming the account (nor main keep polling it).
    register();
    const first = spawn('sleep', ['30']);
    const second = spawn('sleep', ['30']);
    try {
      capture('codex-tab', `codex\n\n/w\n${first.pid}\n`, past(10));
      expect(Object.keys((await refresh())?.ptys ?? {})).toEqual(['codex-tab']);
      // Codex quit and was started again before the next scan: the capture
      // now names the new CLI, which runs.
      first.kill();
      await once(first, 'exit');
      capture('codex-tab', `codex\n\n/w\n${second.pid}\n`, past(5));
      expect(Object.keys((await refresh())?.ptys ?? {})).toEqual(['codex-tab']);
      second.kill();
      await once(second, 'exit');
      const snap = await refresh();
      expect(snap?.ptys).toEqual({});
      expect(existsSync(join(captures(), 'codex-tab.usage'))).toBe(false);
      // The account and its numbers stay for the popover.
      expect(snap?.accounts).toHaveLength(1);
    } finally {
      first.kill();
      second.kill();
    }
  });

  it('starts from an empty captures folder - every capture there died with the last run', async () => {
    // A crash or a force quit never reaches forgetUsageCapture: the capture
    // would map a reopened tab to an account before its agent said anything,
    // and the tables would pile up.
    capture('conversation:abc', `claude\n\n/w\n${claudeStatus(1, 2)}`);
    writeFileSync(join(captures(), 'conversation%3Aabc.usage.statusline'), '');
    writeFileSync(join(captures(), 'conversation%3Aabc.usage.statusline.0'), 'default-line');
    register();
    expect(readdirSync(captures())).toEqual([]);
    expect((await get())?.ptys).toEqual({});
  });

  it('remembers accounts and their numbers across a restart', async () => {
    register();
    capture('tab', `claude\n${home}/.claude-work\n/w\n${claudeStatus(42, 61)}`);
    await refresh();
    dispose?.();
    dispose = null;
    rmSync(captures(), { recursive: true, force: true });
    register();
    const snap = await get();
    expect(snap?.ptys).toEqual({});
    expect(snap?.accounts[0]).toMatchObject({
      label: 'work',
      windows: [{ usedPercent: 42 }, { usedPercent: 61 }],
    });
  });
});

describe('prepareUsageCapture', () => {
  const tableOf = (file: string): Array<[string, string]> =>
    readFileSync(`${file}.statusline`, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((row) => {
        const [dir, commandFile] = row.split('\t');
        return [dir, readFileSync(commandFile, 'utf8')];
      });

  /**
   * The table rows for the config dir `name` under home: on Windows each dir
   * also gets its Git Bash spelling (`/c/...`), which is what the status line
   * script sees there.
   */
  const rows = (name: string, line: string): Array<[string, string]> => {
    const dir = join(home, name);
    const msys = process.platform === 'win32' ? msysPath(dir) : null;
    return msys
      ? [
          [dir, line],
          [msys, line],
        ]
      : [[dir, line]];
  };

  it("writes each candidate config dir's own status line command next to the capture file", () => {
    register();
    const file = prepareUsageCapture('conversation:abc', join(root, 'project'));
    expect(file).toBe(join(captures(), 'conversation%3Aabc.usage'));
    expect(tableOf(file!)).toEqual([
      ...rows('.claude', 'default-line'),
      ...rows('.claude-work', 'work-line'),
    ]);
  });

  it("lets the project's settings win, as they do for Claude", () => {
    register();
    const project = join(root, 'project');
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(
      join(project, '.claude', 'settings.local.json'),
      JSON.stringify({ statusLine: { command: 'project-line' } }),
    );
    const file = prepareUsageCapture('tab', project);
    expect(tableOf(file!)).toEqual([
      ...rows('.claude', 'project-line'),
      ...rows('.claude-work', 'project-line'),
    ]);
  });

  it('adds a config dir the first time a capture names it', async () => {
    // A wrapper may point at any folder; the first refresh prints nothing, the
    // next one finds the row.
    register();
    const elsewhere = join(root, 'profiles', 'acme');
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(
      join(elsewhere, 'settings.json'),
      JSON.stringify({ statusLine: { command: 'acme-line' } }),
    );
    const file = prepareUsageCapture('tab', join(root, 'project'))!;
    expect(tableOf(file).map(([d]) => d)).not.toContain(elsewhere);
    capture('tab', `claude\n${elsewhere}\n/w\n{}`);
    await refresh();
    expect(tableOf(file)).toContainEqual([elsewhere, 'acme-line']);
  });

  it('reads the project settings where the agent runs, not only where the tab started', async () => {
    // `cd app && claude-personal`: Claude reads app/.claude, one folder below
    // the launch cwd the table was first built from.
    register();
    const project = join(root, 'project');
    const app = join(project, 'app');
    mkdirSync(join(app, '.claude'), { recursive: true });
    writeFileSync(
      join(app, '.claude', 'settings.json'),
      JSON.stringify({ statusLine: { command: 'app-line' } }),
    );
    // Another tab has already reported the default config dir, so a new dir is
    // not what triggers the rebuild.
    capture('other', `claude\n\n${project}\n{}`, past(10));
    await refresh();
    const file = prepareUsageCapture('tab', project)!;
    expect(tableOf(file)[0]).toEqual(rows('.claude', 'default-line')[0]);
    capture('tab', `claude\n\n${app}\n{}`);
    await refresh();
    expect(tableOf(file)).toEqual([
      ...rows('.claude', 'app-line'),
      ...rows('.claude-work', 'app-line'),
    ]);
  });

  it('starts a new launch unattributed', async () => {
    register();
    capture('tab', `claude\n\n/w\n{}`);
    expect(Object.keys((await refresh())?.ptys ?? {})).toEqual(['tab']);
    prepareUsageCapture('tab', join(root, 'project'));
    expect((await refresh())?.ptys).toEqual({});
  });

  it('forgets every file of a pty, table and commands included', () => {
    register();
    prepareUsageCapture('tab', join(root, 'project'));
    capture('tab', `claude\n\n/w\n{}`);
    prepareUsageCapture('other', join(root, 'project'));
    forgetUsageCapture('tab');
    expect(readdirSync(captures()).every((n) => n.startsWith('other'))).toBe(true);
    expect(existsSync(join(captures(), 'other.usage.statusline'))).toBe(true);
  });
});

describe('accounts on remote hosts', () => {
  /** A stand-in for the host manager: one host, `build-box`, driven by hand. */
  function fakeHosts(hostHome: string) {
    const listeners = {
      event: new Set<(hostId: string, ev: unknown) => void>(),
      attached: new Set<(hostId: string) => void>(),
      removed: new Set<(hostId: string) => void>(),
    };
    const state = { value: 'usage' as 'usage' | 'old' | 'down' };
    const asked: unknown[] = [];
    const listed: { captures: unknown[] } = { captures: [] };
    let answer: unknown = { ok: true, email: 'emmaw@example.com', plan: 'Max' };
    const source: HostUsageSource = {
      onEvent: (l) => (listeners.event.add(l), () => listeners.event.delete(l)),
      onAttached: (l) => (listeners.attached.add(l), () => listeners.attached.delete(l)),
      onRemoved: (l) => (listeners.removed.add(l), () => listeners.removed.delete(l)),
      state: () => state.value,
      list: async () => listed,
      ask: async (_hostId, args) => {
        asked.push(args);
        if (state.value === 'down') throw Object.assign(new Error('down'), { code: 'EHOSTDOWN' });
        return answer;
      },
      label: () => 'build-box',
      home: () => hostHome,
    };
    return {
      source,
      state,
      asked,
      listed,
      setAnswer: (a: unknown) => {
        answer = a;
      },
      emit: (ev: unknown) => listeners.event.forEach((l) => l('build-box', ev)),
      attach: () => listeners.attached.forEach((l) => l('build-box')),
      remove: () => listeners.removed.forEach((l) => l('build-box')),
    };
  }

  const claudeCapture = (dirEnv: string, five: number, week: number) => ({
    provider: 'claude',
    dirEnv,
    cwd: '/home/emmaw/src/acme',
    status: JSON.parse(claudeStatus(five, week)),
    pid: null,
  });

  function registerWith(hosts: ReturnType<typeof fakeHosts>): void {
    dispose = registerAgentUsageIpc({
      ipc,
      windows: () => [window as never],
      root: join(root, 'agent-usage'),
      home,
      timers: false,
      findBinary: async (name) => join(bin, name),
      hosts: hosts.source,
    });
  }

  it("files a host's capture under an account keyed by its machine and maps the pty", async () => {
    const hosts = fakeHosts('/home/emmaw');
    registerWith(hosts);
    hosts.emit({
      type: 'usage',
      ptyId: 'conversation:remote-1',
      capture: claudeCapture('', 42, 61),
      mtimeMs: past(5),
    });
    const snap = await get();
    expect(snap?.ptys).toEqual({
      'conversation:remote-1': 'host:build-box|claude:/home/emmaw/.claude',
    });
    expect(snap?.accounts[0]).toMatchObject({
      hostId: 'build-box',
      dir: '/home/emmaw/.claude',
      label: 'default',
      windows: [{ usedPercent: 42 }, { usedPercent: 61 }],
    });
    // Its email comes from the HOST's CLI, through its daemon - never this machine's.
    await vi.waitFor(async () =>
      expect((await get())?.accounts[0].email).toBe('emmaw@example.com'),
    );
    expect(hosts.asked).toEqual([
      { provider: 'claude', dir: '/home/emmaw/.claude', explicitDir: false, force: false },
    ]);
    expect(calls('claude-calls')).toBe(0);
  });

  it("keeps a Mac host's account with the laptop's very path as a second row", async () => {
    // A Mac host may have /Users/emmaw/.claude like the laptop: two logins.
    const hosts = fakeHosts(home);
    registerWith(hosts);
    capture('local-tab', `claude\n\n/w\n${claudeStatus(10, 20)}`, past(10));
    await refresh();
    hosts.emit({
      type: 'usage',
      ptyId: 'remote-tab',
      capture: claudeCapture('', 80, 90),
      mtimeMs: past(5),
    });
    const snap = await get();
    expect(snap?.accounts.map((a) => [a.key, a.windows[0]?.usedPercent]).sort()).toEqual(
      [
        [`claude:${home}/.claude`, 10],
        [`host:build-box|claude:${home}/.claude`, 80],
      ].sort(),
    );
    expect(snap?.ptys).toEqual({
      'local-tab': `claude:${home}/.claude`,
      'remote-tab': `host:build-box|claude:${home}/.claude`,
    });
  });

  it("drops a host pty on usage-gone and never on this machine's own scans", async () => {
    const hosts = fakeHosts('/home/emmaw');
    registerWith(hosts);
    hosts.emit({ type: 'usage', ptyId: 'r1', capture: claudeCapture('', 1, 2), mtimeMs: past(5) });
    // The local scan finds no capture file for r1: it must not drop it.
    await refresh();
    expect((await get())?.ptys).toHaveProperty('r1');
    hosts.emit({ type: 'usage-gone', ptyId: 'r1' });
    const snap = await get();
    expect(snap?.ptys).toEqual({});
    // The account and its last numbers stay, as locally.
    expect(snap?.accounts[0].windows.map((w) => w.usedPercent)).toEqual([1, 2]);
  });

  it('ignores a malformed host event', async () => {
    const hosts = fakeHosts('/home/emmaw');
    registerWith(hosts);
    hosts.emit({ type: 'usage', ptyId: 'r1', capture: { provider: 'gemini' }, mtimeMs: 1 });
    hosts.emit({ type: 'usage', ptyId: '', capture: claudeCapture('', 1, 2), mtimeMs: 1 });
    expect(await get()).toEqual({ accounts: [], ptys: {} });
  });

  it('keeps an unreachable host’s numbers and says so, until it is back', async () => {
    const hosts = fakeHosts('/home/emmaw');
    registerWith(hosts);
    hosts.emit({
      type: 'usage',
      ptyId: 'r1',
      capture: claudeCapture('', 42, 61),
      mtimeMs: past(5),
    });
    await vi.waitFor(() => expect(hosts.asked).toHaveLength(1));
    hosts.state.value = 'down';
    const snap = await refresh(true);
    expect(snap?.accounts[0]).toMatchObject({
      error: 'build-box is unreachable',
      windows: [{ usedPercent: 42 }, { usedPercent: 61 }],
    });
    // Back: the error goes, and what the daemon holds replaces the mapping.
    hosts.state.value = 'usage';
    hosts.listed.captures = [];
    hosts.attach();
    await vi.waitFor(async () => expect((await get())?.accounts[0].error).toBeNull());
    expect((await get())?.ptys).toEqual({});
  });

  it('re-lists a host on attach: a capture that vanished while away goes, a new one maps', async () => {
    const hosts = fakeHosts('/home/emmaw');
    registerWith(hosts);
    hosts.emit({ type: 'usage', ptyId: 'old', capture: claudeCapture('', 1, 2), mtimeMs: past(9) });
    hosts.listed.captures = [
      { ptyId: 'new', capture: claudeCapture('/home/emmaw/.claude-work', 5, 6), mtimeMs: past(3) },
    ];
    hosts.attach();
    await vi.waitFor(async () =>
      expect((await get())?.ptys).toEqual({
        new: 'host:build-box|claude:/home/emmaw/.claude-work',
      }),
    );
  });

  it('asks a host Codex account through the host, never a local codex', async () => {
    const hosts = fakeHosts('/home/emmaw');
    hosts.setAnswer({
      ok: true,
      email: 'jamesc@example.com',
      plan: 'Plus',
      windows: [
        { id: 'primary', label: '5h window', usedPercent: 18, resetsAt: 1_900_000_000_000 },
      ],
    });
    registerWith(hosts);
    hosts.emit({
      type: 'usage',
      ptyId: 'r-codex',
      capture: { provider: 'codex', dirEnv: '', cwd: '/w', status: null, pid: 4242 },
      mtimeMs: past(2),
    });
    await vi.waitFor(async () =>
      expect((await get())?.accounts[0]).toMatchObject({
        key: 'host:build-box|codex:/home/emmaw/.codex',
        email: 'jamesc@example.com',
        windows: [{ usedPercent: 18 }],
      }),
    );
    expect(calls('codex-home')).toBe(0);
    // A refresh forces the host's ask again.
    await refresh(true);
    expect(hosts.asked.at(-1)).toMatchObject({ provider: 'codex', force: true });
  });

  it('names the host when its CLI is missing there', async () => {
    const hosts = fakeHosts('/home/emmaw');
    hosts.setAnswer({ ok: false, error: 'Codex CLI not found', notFound: true });
    registerWith(hosts);
    hosts.emit({
      type: 'usage',
      ptyId: 'r-codex',
      capture: { provider: 'codex', dirEnv: '', cwd: '/w', status: null, pid: 7 },
      mtimeMs: past(2),
    });
    await vi.waitFor(async () =>
      expect((await get())?.accounts[0].error).toBe('Codex CLI not found on build-box'),
    );
  });

  it('asks nothing of a host whose daemon predates usage', async () => {
    const hosts = fakeHosts('/home/emmaw');
    hosts.state.value = 'old';
    registerWith(hosts);
    hosts.emit({ type: 'usage', ptyId: 'r1', capture: claudeCapture('', 1, 2), mtimeMs: past(2) });
    await refresh(true);
    expect(hosts.asked).toEqual([]);
  });

  it("forgets a removed host's accounts", async () => {
    const hosts = fakeHosts('/home/emmaw');
    registerWith(hosts);
    capture('local-tab', `claude\n\n/w\n${claudeStatus(10, 20)}`, past(10));
    await refresh();
    hosts.emit({ type: 'usage', ptyId: 'r1', capture: claudeCapture('', 1, 2), mtimeMs: past(2) });
    hosts.remove();
    const snap = await get();
    expect(snap?.accounts.map((a) => a.key)).toEqual([`claude:${home}/.claude`]);
    expect(snap?.ptys).toEqual({ 'local-tab': `claude:${home}/.claude` });
  });
});
