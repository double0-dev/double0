import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AGENT_INSTRUCTIONS,
  AGENT_INSTRUCTIONS_HOST,
  D0_AGENT_ALLOW,
  D0_CLI_SCRIPT,
  d0CliScript,
  posixLauncher,
} from './d0-cli';

let dir: string;
let script: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'd0-cli-'));
  script = join(dir, 'd0-cli.js');
  writeFileSync(script, D0_CLI_SCRIPT);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** `spawnSync` with a timeout: a stuck child must not hang the worker. */
const runSync = (args: string[]) =>
  spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 10_000 });

/** Run the CLI in a child Node (async: the fake server lives in this process). */
function d0(
  args: string[],
  env: Record<string, string>,
  stdin?: string,
): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [script, ...args], {
      env: { PATH: process.env.PATH ?? '', ...env },
    });
    const timer = setTimeout(() => p.kill('SIGKILL'), 10_000);
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    if (stdin !== undefined) p.stdin.end(stdin);
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

/** A fake app socket: records each request, answers `answer`. */
async function fakeApp(answer: unknown = { code: 0, out: 'ok' }) {
  // Windows listens on a named pipe, as the app does there (agentSocketPath).
  const sock =
    process.platform === 'win32' ? `\\\\.\\pipe\\d0-cli-${randomUUID()}` : join(dir, 's.sock');
  const got: unknown[] = [];
  const server: Server = createServer((c) => {
    let buf = '';
    c.on('data', (d) => {
      buf += d;
      if (!buf.includes('\n')) return;
      got.push(JSON.parse(buf));
      c.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((r) => server.listen(sock, r));
  return {
    got,
    env: { DOUBLE0_BROWSER_SOCKET: sock, DOUBLE0_BROWSER_TOKEN: 'pty.tok' },
    close: () => server.close(),
  };
}

describe('the d0 script', () => {
  it('prints its help without a session', () => {
    const r = runSync(['browser', '--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('d0 browser snapshot');
  });

  it('prints every namespace for d0 and d0 --help, and a namespace help for d0 <ns>', () => {
    for (const args of [[], ['--help'], ['help']]) {
      const r = runSync(args);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('d0 browser');
      expect(r.stdout).toContain('d0 commands');
    }
    for (const args of [['commands'], ['commands', '--help']]) {
      const r = runSync(args);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('d0 commands add <name> [--preview] -- <command>');
      expect(r.stdout).toContain('--stdin');
    }
  });

  it('refuses a namespace it does not know, with the list', () => {
    const r = runSync(['nope', 'x']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('no command "nope"');
    expect(r.stderr).toContain('d0 commands');
  });

  it('says where it runs when the env has no session', async () => {
    const r = await d0(['browser', 'tabs'], {});
    expect(r.code).toBe(3);
    expect(r.err).toContain('double0 terminal');
  });

  it('sends a browser request as every earlier build did and prints the answer', async () => {
    const app = await fakeApp({ code: 2, out: 'partial', err: 'not allowed' });
    const r = await d0(['browser', 'fill', 'e3', 'hello world', '--tab', 'ab12', '--new'], app.env);
    app.close();
    // No `ns`: an app that predates namespaces still answers.
    expect(app.got).toEqual([
      {
        v: 1,
        token: 'pty.tok',
        cmd: 'fill',
        args: ['e3', 'hello world'],
        flags: { tab: 'ab12', new: true },
      },
    ]);
    expect(r).toMatchObject({ code: 2, out: 'partial\n', err: 'd0: not allowed\n' });
  });

  it('folds what follows -- into a browser request’s arguments', async () => {
    const app = await fakeApp();
    await d0(['browser', 'fill', 'e3', '--', '--not-a-flag'], app.env);
    app.close();
    expect(app.got).toEqual([expect.objectContaining({ args: ['e3', '--not-a-flag'], flags: {} })]);
    expect(app.got[0]).not.toHaveProperty('rest');
  });

  it('stops parsing flags at -- and sends the rest verbatim with the namespace', async () => {
    const app = await fakeApp({ code: 0, out: 'saved' });
    const r = await d0(
      ['commands', 'add', 'Dev server', '--preview', '--', 'pnpm', 'dev', '--port', '3000'],
      app.env,
    );
    app.close();
    expect(app.got).toEqual([
      {
        v: 1,
        ns: 'commands',
        token: 'pty.tok',
        cmd: 'add',
        args: ['Dev server'],
        flags: { preview: true },
        rest: ['pnpm', 'dev', '--port', '3000'],
      },
    ]);
    expect(r).toMatchObject({ code: 0, out: 'saved\n' });
  });

  it('runs a one-word command with no more words, and prints its help on --help', async () => {
    const help = runSync(['sessions', '--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('d0 sessions [--json]');
    const app = await fakeApp({ code: 0, out: '* 11111111\tidle' });
    const r = await d0(['sessions', '--json'], app.env);
    await d0(['notify', 'build', 'is', 'green'], app.env);
    app.close();
    expect(app.got).toEqual([
      { v: 1, ns: 'sessions', token: 'pty.tok', cmd: 'sessions', args: [], flags: { json: true } },
      {
        v: 1,
        ns: 'notify',
        token: 'pty.tok',
        cmd: 'notify',
        args: ['build', 'is', 'green'],
        flags: {},
      },
    ]);
    expect(r.code).toBe(0);
  });

  it("sends d0 open's file absolute, made against the shell's folder, its :line kept", async () => {
    const app = await fakeApp();
    const p = spawn(process.execPath, [script, 'open', 'src/app.ts:12:3'], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? '', ...app.env },
    });
    await new Promise((r) => p.on('close', r));
    const q = spawn(process.execPath, [script, 'open', '/abs/x.ts'], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? '', ...app.env },
    });
    await new Promise((r) => q.on('close', r));
    app.close();
    expect(app.got).toEqual([
      expect.objectContaining({
        ns: 'open',
        cmd: 'open',
        args: [join(realpathSync(dir), 'src/app.ts') + ':12:3'],
      }),
      expect.objectContaining({ ns: 'open', cmd: 'open', args: [resolvePath('/abs/x.ts')] }),
    ]);
  });

  it('reads the command from stdin with --stdin, quotes intact', async () => {
    const app = await fakeApp();
    const text = `echo "it's \\"quoted\\"" | grep -v '&'`;
    await d0(['commands', 'add', 'Quoted', '--stdin'], app.env, `${text}\n`);
    app.close();
    expect(app.got).toEqual([
      expect.objectContaining({ ns: 'commands', flags: { stdin: true }, rest: [text] }),
    ]);
  });

  it('exits with the code the app answered, and 1 for an answer it cannot read', async () => {
    for (const code of [0, 1, 2, 3]) {
      const app = await fakeApp({ code, err: code ? 'no' : undefined });
      const r = await d0(['commands', 'list'], app.env);
      app.close();
      expect(r.code).toBe(code);
    }
    const app = await fakeApp('not json');
    // A JSON string is valid JSON: no code in it reads as failed.
    const r = await d0(['commands', 'list'], app.env);
    app.close();
    expect(r.code).toBe(1);
  });

  it('says double0 needs updating when an app from before namespaces answers', async () => {
    // What a 0.8.7 app answers to `d0 commands add`: it reads `add` as a browser verb.
    const app = await fakeApp({ code: 1, err: 'unknown command add - see `d0 browser --help`' });
    const r = await d0(['commands', 'add', 'Dev', '--', 'pnpm dev'], app.env);
    app.close();
    expect(r.code).toBe(1);
    expect(r.err).toContain('older than its d0 command and has no d0 commands - update double0');
  });

  it('reports an app that is not running', async () => {
    const r = await d0(['commands', 'list'], {
      DOUBLE0_BROWSER_SOCKET: join(dir, 'none.sock'),
      DOUBLE0_BROWSER_TOKEN: 'x.y',
    });
    expect(r.code).toBe(3);
    expect(r.err).toContain('not reachable');
  });
});

describe('posixLauncher', () => {
  it('runs the script with the app binary as Node, quoting paths', () => {
    expect(posixLauncher("/Apps/it's.app/bin", '/x/d0-cli.js')).toContain(
      `ELECTRON_RUN_AS_NODE=1 exec '/Apps/it'\\''s.app/bin' '/x/d0-cli.js' "$@"`,
    );
  });
});

describe('what agents are told', () => {
  it('names each namespace in a short text', () => {
    expect(AGENT_INSTRUCTIONS).toContain('d0 browser --help');
    expect(AGENT_INSTRUCTIONS).toContain('d0 commands add');
    // Every session's start pays for these lines.
    expect(AGENT_INSTRUCTIONS.split('\n').length).toBeLessThanOrEqual(25);
    expect(AGENT_INSTRUCTIONS.length).toBeLessThan(2500);
  });

  it("lets Claude run d0 browser and the commands verbs, and nothing that isn't listed", () => {
    expect(D0_AGENT_ALLOW).toContain('Bash(d0 browser:*)');
    for (const verb of ['list', 'add'])
      expect(D0_AGENT_ALLOW).toContain(`Bash(d0 commands ${verb}:*)`);
    // `run` starts a saved command whose script the agent may have edited, and
    // `remove` can take a user's command away: both fall to the user's own
    // permission prompt.
    for (const verb of ['run', 'remove'])
      expect(D0_AGENT_ALLOW.some((r) => r.includes(`d0 commands ${verb}`))).toBe(false);
    // Never a whole namespace past the browser: a verb added later must not be
    // allowed by accident.
    expect(D0_AGENT_ALLOW).not.toContain('Bash(d0 commands:*)');
    // One-word commands (`d0 open`, `d0 notify`, `d0 sessions`, `d0 servers`,
    // `d0 usage` - read only) are each their one verb.
    expect(D0_AGENT_ALLOW.filter((r) => r.endsWith(':*)') && !/ \w+ \w+:\*\)$/.test(r))).toEqual([
      'Bash(d0 browser:*)',
      'Bash(d0 open:*)',
      'Bash(d0 notify:*)',
      'Bash(d0 sessions:*)',
      'Bash(d0 servers:*)',
      'Bash(d0 usage:*)',
    ]);
  });

  it('lets Claude read a d0 tab but never open one unasked', () => {
    // `tab new -- <cmd>` runs text the agent wrote: the user's own permission
    // prompt stays in front of it, on top of double0's once-per-session ask.
    expect(D0_AGENT_ALLOW).toContain('Bash(d0 tab output:*)');
    expect(D0_AGENT_ALLOW.some((r) => r.includes('d0 tab new'))).toBe(false);
    expect(D0_AGENT_ALLOW).not.toContain('Bash(d0 tab:*)');
  });
});

describe('d0 on a remote host', () => {
  it("says the host's localhost opens through a forward and screenshots stay on the host", () => {
    const host = join(dir, 'd0-host.js');
    writeFileSync(host, d0CliScript({ host: true }));
    const r = spawnSync(process.execPath, [host, 'browser', '--help'], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(r.stdout).toContain('localhost means this machine');
    expect(r.stdout).toContain('saved on this\n');
    // No promise of previews of arbitrary files there.
    expect(r.stdout).not.toContain('workspace files');
    expect(runSync(['browser', '--help']).stdout).toContain('workspace files');
    expect(AGENT_INSTRUCTIONS_HOST).toContain('forwarded port');
    expect(AGENT_INSTRUCTIONS_HOST).not.toContain('workspace file');
    expect(AGENT_INSTRUCTIONS).toContain('workspace file');
    expect(AGENT_INSTRUCTIONS_HOST).toContain('d0 commands add');
  });
});

describe('d0 session wait (long waits are the client loop)', () => {
  /** A fake app answering each request in turn from `answers` (the last repeats). */
  async function sequenceApp(answers: unknown[]) {
    const sock =
      process.platform === 'win32' ? `\\\\.\\pipe\\d0-cli-${randomUUID()}` : join(dir, 'w.sock');
    const got: Array<{ flags: Record<string, unknown> }> = [];
    const server: Server = createServer((c) => {
      let buf = '';
      c.on('data', (d) => {
        buf += d;
        if (!buf.includes('\n')) return;
        got.push(JSON.parse(buf));
        c.end(JSON.stringify(answers[Math.min(got.length - 1, answers.length - 1)]));
      });
    });
    await new Promise<void>((r) => server.listen(sock, r));
    return {
      got,
      env: { DOUBLE0_BROWSER_SOCKET: sock, DOUBLE0_BROWSER_TOKEN: 'pty.tok' },
      close: () => server.close(),
    };
  }
  const state = (status: string, settled: boolean) => ({
    code: 0,
    out: JSON.stringify({ id: '0123456789abcdef', status, settled }),
  });

  it('asks again while the session works and prints the status it settled on', async () => {
    const app = await sequenceApp([
      state('working', false),
      state('working', false),
      state('idle', true),
    ]);
    const r = await d0(['session', 'wait', '01234567', '--timeout', '30'], app.env);
    app.close();
    expect(r.code).toBe(0);
    expect(r.out).toBe('01234567 idle\n');
    expect(app.got).toHaveLength(3);
    // Each round carries what is left of the timeout, never more.
    for (const req of app.got) expect(Number(req.flags.timeout)).toBeLessThanOrEqual(30);
  });

  it('gives up with exit 1 once its own timeout passes', async () => {
    const app = await sequenceApp([state('working', false)]);
    const r = await d0(['session', 'wait', '01234567', '--timeout', '1'], app.env);
    app.close();
    expect(r.code).toBe(1);
    expect(r.err).toContain('still working after 1 s');
  });

  it('refuses a timeout past the hour before asking anything', async () => {
    const app = await sequenceApp([state('idle', true)]);
    const r = await d0(['session', 'wait', '01234567', '--timeout', '3601'], app.env);
    app.close();
    expect(r.code).toBe(1);
    expect(app.got).toHaveLength(0);
  });

  it('passes a refusal through as it came', async () => {
    const app = await sequenceApp([{ code: 2, err: 'agents may not use d0 session' }]);
    const r = await d0(['session', 'wait', '01234567'], app.env);
    app.close();
    expect(r.code).toBe(2);
    expect(r.err).toContain('agents may not use d0 session');
  });

  it('never lets Claude start, prompt or wait on sessions unasked', () => {
    // Only its help: `Bash(d0 sessions:*)` (the list) is a different word,
    // and Claude matches a rule's prefix by whole command text.
    expect(
      D0_AGENT_ALLOW.filter((r) => r.startsWith('Bash(d0 session ') || r === 'Bash(d0 session:*)'),
    ).toEqual(['Bash(d0 session --help)']);
  });
});
