import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import {
  USAGE_CAPTURE_HEADER,
  accountKey,
  accountLabel,
  claudeAuthInfo,
  claudeFreshness,
  claudeWindows,
  codexAccountInfo,
  codexRequests,
  codexWindows,
  effectiveStatusLine,
  fromMsysPath,
  mergeWindows,
  msysPath,
  parseCapture,
  planLabel,
  readCodexResponses,
  resolveAgentDir,
  sortAccounts,
  statusLineMap,
  windowLabel,
  type UsageAccount,
  machineAccountKey,
} from './agent-usage-model';

const HOME = '/Users/emmaw';

describe('parseCapture', () => {
  it('reads a Claude capture: provider, the config dir as the agent saw it, cwd and the status JSON', () => {
    const status = {
      rate_limits: { five_hour: { used_percentage: 42, resets_at: 1_900_000_000 } },
    };
    const text = `${USAGE_CAPTURE_HEADER}\nclaude\n/Users/emmaw/.claude-work\n/work/acme\n${JSON.stringify(status)}`;
    expect(parseCapture(text)).toEqual({
      provider: 'claude',
      dirEnv: '/Users/emmaw/.claude-work',
      cwd: '/work/acme',
      status,
      pid: null,
    });
  });

  it('keeps an unset config dir as the empty string - unset and ~/.claude differ to Claude', () => {
    const c = parseCapture(`${USAGE_CAPTURE_HEADER}\ncodex\n\n/work/acme\n`);
    expect(c).toEqual({
      provider: 'codex',
      dirEnv: '',
      cwd: '/work/acme',
      status: null,
      pid: null,
    });
  });

  it("reads the pid of a Codex capture - the CLI's, which tells when it has exited", () => {
    expect(parseCapture(`${USAGE_CAPTURE_HEADER}\ncodex\n\n/w\n4242\n`)?.pid).toBe(4242);
    // Anything else is no pid: never a guess that could name a live process.
    expect(parseCapture(`${USAGE_CAPTURE_HEADER}\ncodex\n\n/w\n0\n`)?.pid).toBeNull();
    expect(parseCapture(`${USAGE_CAPTURE_HEADER}\ncodex\n\n/w\n42x\n`)?.pid).toBeNull();
    expect(parseCapture(`${USAGE_CAPTURE_HEADER}\nclaude\n\n/w\n4242\n`)?.pid).toBeNull();
  });

  it('keeps the account when the status JSON is cut short, with no status', () => {
    // The script renames a finished temp file into place, but a foreign writer
    // or a full disk can still leave a truncated body.
    const c = parseCapture(`${USAGE_CAPTURE_HEADER}\nclaude\n\n/w\n{"rate_limits": {`);
    expect(c?.provider).toBe('claude');
    expect(c?.status).toBeNull();
  });

  it('refuses anything that is not a capture', () => {
    expect(parseCapture('')).toBeNull();
    expect(parseCapture('double0-usage 2\nclaude\n\n/w\n{}')).toBeNull();
    expect(parseCapture(`${USAGE_CAPTURE_HEADER}\ngemini\n\n/w\n`)).toBeNull();
    expect(parseCapture(`${USAGE_CAPTURE_HEADER}\nclaude`)).toBeNull();
  });
});

describe('accounts', () => {
  it('resolves an unset dir to the provider default and expands ~', () => {
    expect(resolveAgentDir('claude', '', HOME)).toBe(join(HOME, '.claude'));
    expect(resolveAgentDir('codex', '  ', HOME)).toBe(join(HOME, '.codex'));
    expect(resolveAgentDir('claude', '~/.claude-work', HOME)).toBe(join(HOME, '.claude-work'));
    expect(resolveAgentDir('claude', '/Users/emmaw/.claude-work/', HOME)).toBe(
      '/Users/emmaw/.claude-work',
    );
  });

  it('keys an account by provider and dir, so the same folder name never collides across CLIs', () => {
    expect(accountKey('claude', '/x/.claude', true, HOME)).not.toBe(
      accountKey('codex', '/x/.claude', true, HOME),
    );
    expect(accountKey('claude', '/Users/emmaw/.claude-work', true, HOME)).toBe(
      'claude:/Users/emmaw/.claude-work',
    );
  });

  it("keeps Claude's default folder reached with CLAUDE_CONFIG_DIR set apart from the unset default", () => {
    // Claude names its keychain entry after the variable: set to ~/.claude is
    // a second login in the same folder, with its own limits.
    // The default folders as main builds them (`join(home, …)`): native
    // separators, so the fixture holds on Windows too.
    const claudeDir = join(HOME, '.claude');
    const codexDir = join(HOME, '.codex');
    const unset = accountKey('claude', claudeDir, false, HOME);
    const set = accountKey('claude', claudeDir, true, HOME);
    expect(unset).toBe(`claude:${claudeDir}`);
    expect(set).not.toBe(unset);
    expect(accountLabel('claude', claudeDir, true, HOME)).toBe('~/.claude');
    // Codex keeps its login in the folder: set or not, one account.
    expect(accountKey('codex', codexDir, true, HOME)).toBe(
      accountKey('codex', codexDir, false, HOME),
    );
    expect(accountLabel('codex', codexDir, true, HOME)).toBe('default');
  });

  it('labels the default dir default, and a sibling by what follows the CLI name', () => {
    expect(accountLabel('claude', join(HOME, '.claude'), false, HOME)).toBe('default');
    expect(accountLabel('claude', '/Users/emmaw/.claude-work', true, HOME)).toBe('work');
    expect(accountLabel('claude', '/Users/emmaw/.claude_personal', true, HOME)).toBe('personal');
    expect(accountLabel('codex', join(HOME, '.codex'), false, HOME)).toBe('default');
    expect(accountLabel('codex', '/Users/emmaw/.codex-work', true, HOME)).toBe('work');
  });

  it('labels any other folder by its own name, or its parent when it is a bare .claude elsewhere', () => {
    expect(accountLabel('claude', '/Volumes/acme/agent-home', true, HOME)).toBe('agent-home');
    expect(accountLabel('claude', '/Users/emmaw/profiles/acme/.claude', true, HOME)).toBe('acme');
  });

  it('title-cases a plan and drops an empty one', () => {
    expect(planLabel('max')).toBe('Max');
    expect(planLabel('plus')).toBe('Plus');
    expect(planLabel('team_enterprise')).toBe('Team Enterprise');
    expect(planLabel('')).toBeNull();
    expect(planLabel(undefined)).toBeNull();
  });

  it('orders Claude before Codex and default first', () => {
    const acct = (provider: 'claude' | 'codex', label: string): UsageAccount => ({
      key: `${provider}:${label}`,
      provider,
      dir: `/d/${label}`,
      explicitDir: false,
      label,
      email: null,
      plan: null,
      windows: [],
      updatedAt: null,
      error: null,
    });
    const sorted = sortAccounts([
      acct('codex', 'default'),
      acct('claude', 'work'),
      acct('claude', 'default'),
      acct('claude', 'personal'),
    ]);
    expect(sorted.map((a) => a.key)).toEqual([
      'claude:default',
      'claude:personal',
      'claude:work',
      'codex:default',
    ]);
  });
});

describe('claudeWindows', () => {
  it('reads the documented status line windows in display order, resets in ms', () => {
    const status = {
      rate_limits: {
        seven_day: { used_percentage: 61.2, resets_at: 1_900_000_000 },
        five_hour: { used_percentage: 23.5, resets_at: 1_800_000_000 },
      },
    };
    expect(claudeWindows(status)).toEqual([
      { id: 'five_hour', label: 'Current session', usedPercent: 23.5, resetsAt: 1_800_000_000_000 },
      {
        id: 'seven_day',
        label: 'Week · all models',
        usedPercent: 61.2,
        resetsAt: 1_900_000_000_000,
      },
    ]);
  });

  it('says "no news" (null) when the payload has no rate_limits, never "zero"', () => {
    // Absent before the session's first API response and for API-key logins -
    // treating it as 0 % would wipe the last known numbers on every launch.
    expect(claudeWindows({ model: { id: 'x' } })).toBeNull();
    expect(claudeWindows(null)).toBeNull();
  });

  it('skips a window without a percentage and keeps one without a reset', () => {
    const status = {
      rate_limits: { five_hour: { resets_at: 1 }, seven_day: { used_percentage: 10 } },
    };
    expect(claudeWindows(status)).toEqual([
      { id: 'seven_day', label: 'Week · all models', usedPercent: 10, resetsAt: null },
    ]);
  });
});

describe('claudeFreshness', () => {
  const status = (five: number, apiMs: number, durationMs: number) => ({
    rate_limits: { five_hour: { used_percentage: five, resets_at: 1_900_000_000 } },
    cost: { total_api_duration_ms: apiMs, total_duration_ms: durationMs },
  });

  it('stays put across repaints of an idle session - the wall clock is not news', () => {
    expect(claudeFreshness(status(42, 8_000, 60_000))).toBe(
      claudeFreshness(status(42, 8_000, 61_000)),
    );
  });

  it('moves with a new API response, even when the numbers did not', () => {
    expect(claudeFreshness(status(42, 8_000, 60_000))).not.toBe(
      claudeFreshness(status(42, 9_500, 61_000)),
    );
    expect(claudeFreshness(status(42, 8_000, 60_000))).not.toBe(
      claudeFreshness(status(43, 8_000, 60_000)),
    );
  });
});

describe('codex', () => {
  it('labels a window from its own duration', () => {
    expect(windowLabel(300)).toBe('5h window');
    expect(windowLabel(10080)).toBe('Weekly');
    expect(windowLabel(1440)).toBe('Daily');
    expect(windowLabel(15)).toBe('15m window');
    expect(windowLabel(null)).toBe('Limit');
  });

  it('reads the single-bucket rate limits, either window optional', () => {
    const result = {
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1_730_947_200 },
        secondary: null,
      },
    };
    expect(codexWindows(result)).toEqual([
      { id: 'primary', label: '5h window', usedPercent: 18, resetsAt: 1_730_947_200_000 },
    ]);
    // Seen in the wild: only the weekly window comes back.
    expect(
      codexWindows({
        rateLimits: { primary: null, secondary: { usedPercent: 74, windowDurationMins: 10080 } },
      }),
    ).toEqual([{ id: 'secondary', label: 'Weekly', usedPercent: 74, resetsAt: null }]);
    expect(codexWindows({})).toEqual([]);
  });

  it('reads the account: a ChatGPT login with email and plan, anything else explained', () => {
    expect(
      codexAccountInfo({
        account: { type: 'chatgpt', email: 'emmaw@example.com', planType: 'plus' },
      }),
    ).toEqual({ ok: true, email: 'emmaw@example.com', plan: 'Plus' });
    expect(codexAccountInfo({ account: null, requiresOpenaiAuth: true })).toEqual({
      ok: false,
      error: 'Not signed in to Codex',
    });
    expect(codexAccountInfo({ account: { type: 'apiKey' } })).toEqual({
      ok: false,
      error: 'No plan limits for this sign-in',
    });
  });

  it('sends the handshake first, then the two reads, one JSON message per line', () => {
    const lines = codexRequests('0.3.0');
    expect(lines.every((l) => l.endsWith('\n') && !l.slice(0, -1).includes('\n'))).toBe(true);
    const msgs = lines.map((l) => JSON.parse(l));
    expect(msgs.map((m) => m.method)).toEqual([
      'initialize',
      'initialized',
      'account/read',
      'account/rateLimits/read',
    ]);
    expect(msgs[0].params.clientInfo).toMatchObject({ name: 'double0', version: '0.3.0' });
    // The documented framing omits the jsonrpc field.
    expect(msgs.some((m) => 'jsonrpc' in m)).toBe(false);
  });

  it('collects responses by id across chunk boundaries, skipping notifications and noise', () => {
    const into = new Map<number, { result?: unknown; error?: string }>();
    let rest = readCodexResponses(
      '{"id":0,"result":{"userAgent":"x"}}\n{"method":"account/upd',
      into,
    );
    rest = readCodexResponses(
      `${rest}ated","params":{}}\nnot json\n{"id":2,"error":{"message":"nope"}}\n{"id":1,"res`,
      into,
    );
    expect(rest).toBe('{"id":1,"res');
    expect(into.get(0)).toEqual({ result: { userAgent: 'x' } });
    expect(into.get(2)).toEqual({ error: 'nope' });
    expect(into.has(1)).toBe(false);
  });
});

describe('claudeAuthInfo', () => {
  it('reads the email and plan of a signed-in account', () => {
    const out = JSON.stringify({
      loggedIn: true,
      email: 'emmaw@example.com',
      subscriptionType: 'max',
    });
    expect(claudeAuthInfo(out)).toEqual({ ok: true, email: 'emmaw@example.com', plan: 'Max' });
  });

  it('reports a signed-out account and unreadable output', () => {
    expect(claudeAuthInfo('{"loggedIn":false}')).toEqual({
      ok: false,
      error: 'Not signed in to Claude Code',
    });
    expect(claudeAuthInfo('')).toMatchObject({ ok: false });
  });
});

describe('mergeWindows', () => {
  const w = (id: string, usedPercent: number, resetsAt: number | null) => ({
    id,
    label: id,
    usedPercent,
    resetsAt,
  });

  it('replaces reported windows and keeps a missing one only once it has reset', () => {
    // Claude drops a window from its status line at resets_at; the popover
    // shows it as reset rather than making the row vanish.
    const prev = [w('five_hour', 90, 1_000), w('seven_day', 40, 9_000)];
    expect(mergeWindows(prev, [w('seven_day', 41, 9_000)], 2_000)).toEqual([
      w('five_hour', 90, 1_000),
      w('seven_day', 41, 9_000),
    ]);
  });

  it('drops a missing window that has not reset - the source no longer reports it', () => {
    const prev = [w('five_hour', 90, 5_000), w('seven_day', 40, 9_000)];
    expect(mergeWindows(prev, [w('seven_day', 41, 9_000)], 2_000)).toEqual([
      w('seven_day', 41, 9_000),
    ]);
  });
});

describe('the user status line', () => {
  it('takes local project settings over shared project settings over the config dir', () => {
    const local = { statusLine: { type: 'command', command: 'local.sh' } };
    const project = { statusLine: { type: 'command', command: 'project.sh' } };
    const user = { statusLine: { type: 'command', command: 'user.sh', padding: 2 } };
    expect(effectiveStatusLine([local, project, user])?.command).toBe('local.sh');
    expect(effectiveStatusLine([null, project, user])?.command).toBe('project.sh');
    expect(effectiveStatusLine([null, null, user])).toEqual({ command: 'user.sh', padding: 2 });
  });

  it('skips a settings file whose statusLine names no command', () => {
    const empty = { statusLine: { type: 'command', command: '  ' } };
    const other = { statusLine: { type: 'static', command: 'x' } };
    const user = {
      statusLine: { command: 'user.sh', refreshInterval: 5, hideVimModeIndicator: true },
    };
    expect(effectiveStatusLine([empty, other, user])).toEqual({
      command: 'user.sh',
      refreshInterval: 5,
      hideVimModeIndicator: true,
    });
    expect(effectiveStatusLine([null, {}, 'junk'])).toBeNull();
  });

  it('writes one tab-separated row per dir, leaving out anything that would split a row', () => {
    expect(
      statusLineMap([
        { dir: '/Users/emmaw/.claude', commandFile: '/c/a.0' },
        { dir: '/odd\tdir', commandFile: '/c/a.1' },
        { dir: '/Users/emmaw/.claude-work', commandFile: '/c/a.0' },
      ]),
    ).toBe('/Users/emmaw/.claude\t/c/a.0\n/Users/emmaw/.claude-work\t/c/a.0\n');
  });
});

describe('Git Bash paths (Claude Code on Windows)', () => {
  // The script spells an unset CLAUDE_CONFIG_DIR as `$HOME/.claude`, which
  // under Git Bash is `/c/Users/...` - without that row the user's own status
  // line never chains.
  it('spells a drive path the way Git Bash does', () => {
    expect(msysPath('C:\\Users\\emmaw\\.claude')).toBe('/c/Users/emmaw/.claude');
    expect(msysPath('D:/work/acme/')).toBe('/d/work/acme');
    expect(msysPath('C:\\')).toBe('/c');
  });

  it('leaves anything that is not drive-absolute alone', () => {
    expect(msysPath('/Users/emmaw/.claude')).toBeNull();
    expect(msysPath('~/.claude')).toBeNull();
    expect(msysPath('\\\\server\\share')).toBeNull();
  });

  it('reads a Git Bash $PWD back as a Windows path', () => {
    expect(fromMsysPath('/c/work/production-pipeline')).toBe('C:\\work\\production-pipeline');
    expect(fromMsysPath('/d')).toBe('D:\\');
    // Not a drive mount: a POSIX path (macOS / Linux captures) stays as is.
    expect(fromMsysPath('/Users/emmaw/acme')).toBe('/Users/emmaw/acme');
    expect(fromMsysPath('')).toBe('');
  });
});

describe('machineAccountKey', () => {
  it('puts a host in front of the key and leaves this computer alone', () => {
    expect(machineAccountKey(null, 'claude:/Users/emmaw/.claude')).toBe(
      'claude:/Users/emmaw/.claude',
    );
    expect(machineAccountKey(undefined, 'codex:/Users/emmaw/.codex')).toBe(
      'codex:/Users/emmaw/.codex',
    );
    // The same path on a Mac host is another login - its own key.
    expect(machineAccountKey('build-box', 'claude:/Users/emmaw/.claude#set')).toBe(
      'host:build-box|claude:/Users/emmaw/.claude#set',
    );
  });
});
