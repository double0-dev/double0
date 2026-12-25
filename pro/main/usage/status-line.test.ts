import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { USAGE_FILE_ENV } from '../../../src/main/claude-status-hooks';
import {
  STATUS_LINE_SCRIPT,
  claudeStatusLine,
  statusLineLayoutOf,
  usageStatusLine,
} from './status-line';
import { parseCapture } from './agent-usage-model';

/** Every `spawnSync` here gets a timeout: a stuck child would hang the worker. */
const SYNC_RUN_MS = 10_000;

describe('claudeStatusLine', () => {
  it("runs the capture script, carrying the user's layout fields over", () => {
    const line = claudeStatusLine('/tmp/double0-status-line.sh', {
      padding: 2,
      refreshInterval: 5,
      hideVimModeIndicator: true,
    });
    expect(line).toEqual({
      type: 'command',
      command: "'/tmp/double0-status-line.sh'",
      padding: 2,
      refreshInterval: 5,
      hideVimModeIndicator: true,
    });
    // Without a status line of their own there is nothing to copy.
    expect(claudeStatusLine('/s.sh', null)).toEqual({ type: 'command', command: "'/s.sh'" });
  });
});

describe.skipIf(process.platform === 'win32')('STATUS_LINE_SCRIPT under a real sh', () => {
  // The shape Claude Code documents for status line stdin (trimmed).
  const STATUS = JSON.stringify({
    session_id: 'x',
    model: { display_name: 'Opus' },
    rate_limits: {
      five_hour: { used_percentage: 23.5, resets_at: 1738425600 },
      seven_day: { used_percentage: 41.2, resets_at: 1738857600 },
    },
  });
  let dir: string;
  let home: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'double0-statusline-'));
    home = join(dir, 'home');
    file = join(dir, 'conversation%3Aabc.usage');
    writeFileSync(join(dir, 'line.sh'), STATUS_LINE_SCRIPT, 'utf8');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (env: Record<string, string>, input = STATUS) =>
    spawnSync('sh', [join(dir, 'line.sh')], {
      input,
      cwd: dir,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, ...env },
      encoding: 'utf8',
      timeout: SYNC_RUN_MS,
    });

  /** Point `configDir` at a status line command, the way main writes the table. */
  const table = (rows: Array<[configDir: string, command: string]>): void => {
    const lines = rows.map(([configDir, command], i) => {
      const commandFile = `${file}.statusline.${i}`;
      writeFileSync(commandFile, command, 'utf8');
      return `${configDir}\t${commandFile}\n`;
    });
    writeFileSync(`${file}.statusline`, lines.join(''), 'utf8');
  };

  it('records the status JSON with the account it ran under and where', () => {
    const r = run({ [USAGE_FILE_ENV]: file, CLAUDE_CONFIG_DIR: '/Users/emmaw/.claude-work' });
    expect(r.status).toBe(0);
    const capture = parseCapture(readFileSync(file, 'utf8'));
    expect(capture).toMatchObject({ provider: 'claude', dirEnv: '/Users/emmaw/.claude-work' });
    // macOS reports the temp dir through /private; compare the resolved tail.
    expect(capture?.cwd.endsWith(dir.split('/').pop()!)).toBe(true);
    expect(capture?.status).toEqual(JSON.parse(STATUS));
    // Written to a temp name and renamed - nothing half-written stays behind.
    expect(existsSync(`${file}.tmp`)).toBe(false);
  });

  it('records an unset config dir as empty - the default login differs from an explicit one', () => {
    run({ [USAGE_FILE_ENV]: file });
    expect(parseCapture(readFileSync(file, 'utf8'))?.dirEnv).toBe('');
  });

  it("chains to the user's own status line for the config dir it runs under", () => {
    // Ours takes the statusLine slot; without the chain their line vanishes.
    table([
      [`${home}/.claude`, `printf 'default:%s' "$(cat | head -c 11)"`],
      ['/Users/emmaw/.claude-work', "printf 'work'; exit 3"],
    ]);
    const unset = run({ [USAGE_FILE_ENV]: file });
    expect(unset.stdout).toBe('default:{"session_i');
    expect(unset.status).toBe(0);
    const work = run({ [USAGE_FILE_ENV]: file, CLAUDE_CONFIG_DIR: '/Users/emmaw/.claude-work' });
    // Output and exit status pass straight through.
    expect(work.stdout).toBe('work');
    expect(work.status).toBe(3);
  });

  it("hands the user's line its stdin as Claude does, the trailing newline included", () => {
    // `$(cat)` strips it: a `read` then failed and a `while read` loop ran
    // zero times - the user's line went blank.
    table([
      [`${home}/.claude`, `n=0; while IFS= read -r l; do n=$((n+1)); done; printf 'lines:%s' "$n"`],
      ['/Users/emmaw/.claude-work', 'read -r l && printf \'%s\' "${#l}"'],
    ]);
    expect(run({ [USAGE_FILE_ENV]: file })).toMatchObject({ stdout: 'lines:1', status: 0 });
    const work = run({ [USAGE_FILE_ENV]: file, CLAUDE_CONFIG_DIR: '/Users/emmaw/.claude-work' });
    expect(work).toMatchObject({ stdout: String(STATUS.length), status: 0 });
  });

  it('prints nothing for a config dir the table does not know yet, and still records it', () => {
    table([[`${home}/.claude`, "printf 'default'"]]);
    const r = run({ [USAGE_FILE_ENV]: file, CLAUDE_CONFIG_DIR: '/Volumes/acme/.claude-new' });
    expect(r.stdout).toBe('');
    expect(r.status).toBe(0);
    // Main learns the dir from this capture and adds its row for the next refresh.
    expect(parseCapture(readFileSync(file, 'utf8'))?.dirEnv).toBe('/Volumes/acme/.claude-new');
  });

  it('does nothing, quietly, without a capture file or when it cannot write one', () => {
    expect(run({})).toMatchObject({ status: 0, stdout: '', stderr: '' });
    const r = run({ [USAGE_FILE_ENV]: join(dir, 'missing', 'x.usage') });
    expect(r).toMatchObject({ status: 0, stdout: '', stderr: '' });
  });
});

describe('usageStatusLine', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'double0-statusline-entry-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("copies the default config dir's layout fields into the entry", () => {
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({ statusLine: { type: 'command', command: 'mine', padding: 3 } }),
    );
    const line = usageStatusLine(() => null);
    expect(line.script).toBe(STATUS_LINE_SCRIPT);
    expect(line.entry('/tmp/double0-status-line.sh', dir)).toEqual({
      type: 'command',
      command: "'/tmp/double0-status-line.sh'",
      padding: 3,
    });
    // No settings file there: nothing to copy, never a throw.
    expect(statusLineLayoutOf(join(dir, 'missing'))).toBeNull();
  });

  it('hands the materialiser the capture it was given', () => {
    mkdirSync(join(dir, 'captures'));
    const line = usageStatusLine((ptyId) => join(dir, 'captures', `${ptyId}.usage`));
    expect(line.capture('tab', '/w')).toBe(join(dir, 'captures', 'tab.usage'));
    expect(existsSync(join(dir, 'captures', 'tab.usage'))).toBe(false);
  });
});
