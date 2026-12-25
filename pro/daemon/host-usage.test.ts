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
import { afterEach, describe, expect, it } from 'vitest';
import { forgetHostUsageCapture, hostClaudeDirs, prepareHostUsageCapture } from './host-usage';

/** The usage capture a remote host's launch prepares, over real folders. */
const scratch: string[] = [];
afterEach(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

function host() {
  const home = mkdtempSync(join(tmpdir(), 'd0hu-'));
  scratch.push(home);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.claude-work'));
  mkdirSync(join(home, 'acme'));
  return { home, captures: join(home, '.double0', 'agent-usage', 'captures') };
}

describe('the usage capture on a host', () => {
  it("lists the host's Claude config dirs: the default, the env's, the ~/.claude-* siblings", () => {
    const { home } = host();
    expect(hostClaudeDirs(home, { CLAUDE_CONFIG_DIR: '/opt/claude' }).sort()).toEqual(
      [join(home, '.claude'), join(home, '.claude-work'), '/opt/claude'].sort(),
    );
  });

  it("names the user's OWN status line per config dir, read from the host's settings", () => {
    const { home, captures } = host();
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ statusLine: { type: 'command', command: 'echo mine' } }),
    );
    const file = prepareHostUsageCapture(captures, 'conversation:t1', join(home, 'acme'), {
      home,
      env: {},
    })!;
    expect(file).toBe(join(captures, 'conversation%3At1.usage'));
    const table = readFileSync(`${file}.statusline`, 'utf8');
    // Only the dir with a status line has a row; its command sits in a 0600 file.
    expect(table.trim().split('\n')).toHaveLength(1);
    const [dir, commandFile] = table.trim().split('\t');
    expect(dir).toBe(join(home, '.claude'));
    expect(readFileSync(commandFile, 'utf8')).toBe('echo mine');
  });

  it('starts a new launch unattributed and forgets a gone pty entirely', () => {
    const { home, captures } = host();
    const file = prepareHostUsageCapture(captures, 't2', home, { home, env: {} })!;
    writeFileSync(file, '{"stale":true}');
    prepareHostUsageCapture(captures, 't2', home, { home, env: {} });
    expect(existsSync(file)).toBe(false);
    forgetHostUsageCapture(captures, 't2');
    expect(readdirSync(captures)).toEqual([]);
  });

  it('gives up quietly when the folder cannot be made', () => {
    const { home } = host();
    writeFileSync(join(home, 'blocker'), 'x');
    expect(
      prepareHostUsageCapture(join(home, 'blocker', 'captures'), 't3', home, { home, env: {} }),
    ).toBeNull();
  });
});
