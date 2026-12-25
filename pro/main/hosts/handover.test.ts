import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { APP_ORIGIN } from '../../../src/main/ipc-util';
import type { GitRun, GitRunResult } from './handover-git';
import type { HostFs } from '../../../src/main/host-runtime';
import { ipcMain as electronIpcMain } from 'electron';

/** The mocked `ipcMain`: a registrar's shape (pro-ipc.ts), ungated here. */
const testIpc = electronIpcMain;

/**
 * The `handover:*` handlers through the real ipcMain registration over
 * injected deps: a recording git and this machine's files standing in for
 * both sides (two folders, two config dirs). Covers the
 * trust check and payload validation, the transcript move and the record pin.
 */
const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    },
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

const {
  registerHandoverIpc,
  agentDirsResolver,
  localMachineName,
  MAX_TRANSCRIPT_BYTES,
  REMOTE_AGENT_DIRS_SCRIPT,
} = await import('./handover');

const mainFrame = { url: `${APP_ORIGIN}/index.html` };
const trusted = { senderFrame: mainFrame, sender: { mainFrame } };
const untrusted = { senderFrame: { url: 'https://evil.example' }, sender: { mainFrame: {} } };

const FROM_SID = '11111111-2222-4333-8444-555555555555';
const TO_SID = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const CLAUDE_ID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';

let root: string;
let laptopCwd: string;
let serverCwd: string;
let dirs: Record<'laptop' | 'server', { recordsDir: string; configDir: string }>;
const gitCalls: { cwd: string; args: string[] }[] = [];
let gitAnswer: (cwd: string, args: string[]) => GitRunResult;
const remoteError = vi.fn((_cwd: string, _r: GitRunResult, fallback: string) => ({
  error: fallback,
}));
let dispose: () => void;

const call = (channel: string, payload: unknown, event: unknown = trusted) =>
  handlers.get(channel)!(event, payload) as Promise<Record<string, unknown>>;

beforeEach(() => {
  handlers.clear();
  gitCalls.length = 0;
  remoteError.mockClear();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'd0-handover-ipc-')));
  laptopCwd = join(root, 'laptop', 'acme', '.worktree', 'login_fix');
  serverCwd = join(root, 'server', 'home', 'emmaw', 'acme', '.worktree', 'login-fix');
  mkdirSync(laptopCwd, { recursive: true });
  mkdirSync(serverCwd, { recursive: true });
  dirs = {
    laptop: {
      recordsDir: join(root, 'laptop-ud', 'claude-sessions'),
      configDir: join(root, 'laptop-claude'),
    },
    server: {
      recordsDir: join(root, 'server-d0', 'claude-sessions'),
      configDir: join(root, 'server-claude'),
    },
  };
  gitAnswer = () => ({ code: 0, stdout: '', stderr: '' });
  const run: GitRun = async (cwd, args) => {
    gitCalls.push({ cwd, args });
    return gitAnswer(cwd, args);
  };
  const side = (p: string) => (p.startsWith(join(root, 'server')) ? 'server' : 'laptop');
  dispose = registerHandoverIpc(
    {
      run,
      fsFor: () => fsp as unknown as HostFs,
      pathFor: () => path.posix,
      agentDirsFor: async (p) => dirs[side(p)],
      machineLabel: (p) => (side(p) === 'server' ? 'build-box' : 'emmas-laptop'),
      hostLabelOf: (p) => (side(p) === 'server' ? 'build-box' : null),
      hostLabel: (id) => (id === 'h1' ? 'build-box' : id === 'h2' ? 'gpu-box' : null),
      remoteError,
      endSession: async (sid, folder) => {
        ended.push({ sid, folder });
        return [`conversation:${sid}`];
      },
    },
    testIpc,
  );
});

const ended: { sid: string; folder: string }[] = [];

afterEach(() => {
  dispose();
  rmSync(root, { recursive: true, force: true });
});

const slug = (cwd: string) => cwd.replace(/[/._]/g, '-');
const transcriptLines = (cwd: string) =>
  [
    JSON.stringify({
      type: 'user',
      cwd,
      sessionId: CLAUDE_ID,
      message: { content: 'fix the login bug' },
    }),
    JSON.stringify({ type: 'assistant', cwd, sessionId: CLAUDE_ID, message: { content: [] } }),
  ].join('\n') + '\n';

describe('handover IPC: refusals', () => {
  it('answers nothing to an untrusted sender', async () => {
    for (const channel of [
      'handover:inspect',
      'handover:commitPush',
      'handover:prepareTarget',
      'handover:transcript',
      'handover:targetCheck',
      'handover:endSource',
    ]) {
      expect(await call(channel, { path: laptopCwd }, untrusted)).toMatchObject({ code: 'EACCES' });
    }
    expect(gitCalls).toEqual([]);
  });

  it('refuses relative, option-shaped and NUL paths, bad branches and non-uuid ids', async () => {
    expect(await call('handover:inspect', { path: 'acme' })).toMatchObject({ code: 'EINVAL' });
    expect(await call('handover:inspect', { path: '--upload-pack=x' })).toMatchObject({
      code: 'EINVAL',
    });
    expect(await call('handover:inspect', { path: `${laptopCwd}\0` })).toMatchObject({
      code: 'EINVAL',
    });
    expect(await call('handover:inspect', null)).toMatchObject({ code: 'EINVAL' });
    expect(await call('handover:commitPush', { cwd: laptopCwd, branch: '--delete' })).toMatchObject(
      { code: 'EINVAL' },
    );
    expect(
      await call('handover:prepareTarget', {
        repoRoot: serverCwd,
        branch: 'login-fix',
        worktreePath: '-x',
      }),
    ).toMatchObject({ code: 'EINVAL' });
    expect(
      await call('handover:transcript', {
        fromCwd: laptopCwd,
        fromSessionId: '../../etc/passwd',
        toCwd: serverCwd,
        toSessionId: TO_SID,
      }),
    ).toMatchObject({ code: 'EINVAL' });
    expect(gitCalls).toEqual([]);
  });

  it('removes every handler on dispose', () => {
    dispose();
    expect(handlers.size).toBe(0);
    dispose = () => undefined;
  });
});

describe('handover:inspect / commitPush', () => {
  it('reads a side and names its machine', async () => {
    gitAnswer = (_cwd, args) => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel')
        return { code: 0, stdout: `${serverCwd}\n`, stderr: '' };
      if (args[0] === 'symbolic-ref' && args.at(-1) === 'HEAD')
        return { code: 0, stdout: 'login-fix\n', stderr: '' };
      if (args[0] === 'remote')
        return { code: 0, stdout: 'git@github.com:acme/production-pipeline.git\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    expect(await call('handover:inspect', { path: serverCwd })).toMatchObject({
      repoRoot: serverCwd,
      branch: 'login-fix',
      dirty: false,
      originUrl: 'git@github.com:acme/production-pipeline.git',
      machine: 'build-box',
    });
  });

  it('words a refused push the way the Changes tool does', async () => {
    gitAnswer = (_cwd, args) => {
      if (args[0] === 'symbolic-ref' && args.at(-1) === 'HEAD')
        return { code: 0, stdout: 'login-fix\n', stderr: '' };
      if (args[0] === 'push')
        return {
          code: 128,
          stdout: '',
          stderr: 'git@github.com: Permission denied (publickey).\n',
        };
      return { code: 0, stdout: '', stderr: '' };
    };
    remoteError.mockImplementationOnce(() => ({
      error: "build-box's credentials were refused.",
      code: 'EREMOTEAUTH',
    }));
    expect(await call('handover:commitPush', { cwd: serverCwd, branch: 'login-fix' })).toEqual({
      error: "build-box's credentials were refused.",
      code: 'EREMOTEAUTH',
    });
    expect(remoteError.mock.calls[0][1].stderr).toContain('Permission denied');
  });

  it("commits under the hosts' labels - never this computer's name - and refuses an unknown host", async () => {
    const commits: string[] = [];
    gitAnswer = (_cwd, args) => {
      if (args[0] === 'symbolic-ref' && args.at(-1) === 'HEAD')
        return { code: 0, stdout: 'login-fix\n', stderr: '' };
      if (args[0] === 'status') return { code: 0, stdout: ' M auth.ts\n', stderr: '' };
      if (args[0] === 'commit') commits.push(args[args.indexOf('-m') + 1]);
      return { code: 0, stdout: '', stderr: '' };
    };
    await call('handover:commitPush', { cwd: laptopCwd, branch: 'login-fix', toHostId: 'h1' });
    await call('handover:commitPush', { cwd: serverCwd, branch: 'login-fix', toHostId: null });
    await call('handover:commitPush', { cwd: serverCwd, branch: 'login-fix', toHostId: 'h2' });
    expect(commits).toEqual([
      'WIP: handover to build-box',
      'WIP: handover from build-box',
      'WIP: handover from build-box to gpu-box',
    ]);
    expect(commits.join()).not.toContain('emmas-laptop');
    gitCalls.length = 0;
    for (const toHostId of ['nope', 42, { id: 'h1' }]) {
      expect(
        await call('handover:commitPush', { cwd: laptopCwd, branch: 'login-fix', toHostId }),
      ).toMatchObject({ code: 'EINVAL' });
    }
    expect(gitCalls).toEqual([]);
  });

  it('keeps its own code for a failure that is not about credentials', async () => {
    gitAnswer = (_cwd, args) =>
      args[0] === 'symbolic-ref'
        ? { code: 0, stdout: 'main\n', stderr: '' }
        : { code: 0, stdout: '', stderr: '' };
    expect(
      await call('handover:commitPush', { cwd: laptopCwd, branch: 'login-fix' }),
    ).toMatchObject({
      code: 'EBRANCH',
    });
  });
});

describe('handover:targetCheck / endSource', () => {
  it('names the worktree that holds the branch on the target - before anything is pushed', async () => {
    gitAnswer = (_cwd, args) =>
      args[0] === 'worktree'
        ? {
            code: 0,
            stdout: `worktree ${serverCwd}\nHEAD abc\nbranch refs/heads/main\n\nworktree ${serverCwd}/.worktree/fix\nHEAD def\nbranch refs/heads/login-fix\n`,
            stderr: '',
          }
        : { code: 0, stdout: '', stderr: '' };
    expect(
      await call('handover:targetCheck', { repoRoot: serverCwd, branch: 'login-fix' }),
    ).toEqual({
      checkedOutAt: `${serverCwd}/.worktree/fix`,
    });
    expect(await call('handover:targetCheck', { repoRoot: serverCwd, branch: 'other' })).toEqual({
      checkedOutAt: null,
    });
    expect(await call('handover:targetCheck', { repoRoot: serverCwd, branch: '-x' })).toMatchObject(
      {
        code: 'EINVAL',
      },
    );
  });

  it('ends the source session through main, and refuses a bad id or folder', async () => {
    ended.length = 0;
    const sid = '5b0c3a1e-7f2d-4c8e-9a61-2d4f8e0b7c13';
    expect(await call('handover:endSource', { sessionId: sid, folder: laptopCwd })).toEqual({
      ended: [`conversation:${sid}`],
    });
    expect(ended).toEqual([{ sid, folder: laptopCwd }]);
    expect(await call('handover:endSource', { sessionId: 'x', folder: laptopCwd })).toMatchObject({
      code: 'EINVAL',
    });
    expect(await call('handover:endSource', { sessionId: sid, folder: 'rel' })).toMatchObject({
      code: 'EINVAL',
    });
    expect(ended).toHaveLength(1);
  });
});

describe('handover:transcript', () => {
  const move = () =>
    call('handover:transcript', {
      fromCwd: laptopCwd,
      fromSessionId: FROM_SID,
      toCwd: serverCwd,
      toSessionId: TO_SID,
    });

  it('moves the recorded conversation into the target slug with cwd rewritten and pins the new tab', async () => {
    // The tab's record names the live conversation (a /clear moved it off the
    // tab's own uuid); the hook's sidecar names its transcript.
    const live = join(dirs.laptop.configDir, 'projects', 'somewhere-else', `${CLAUDE_ID}.jsonl`);
    mkdirSync(path.dirname(live), { recursive: true });
    writeFileSync(live, transcriptLines(laptopCwd));
    mkdirSync(dirs.laptop.recordsDir, { recursive: true });
    writeFileSync(join(dirs.laptop.recordsDir, FROM_SID), `${CLAUDE_ID}\n`);
    writeFileSync(join(dirs.laptop.recordsDir, `${FROM_SID}.transcript`), live);

    expect(await move()).toMatchObject({ ok: true, claudeSessionId: CLAUDE_ID });
    const copy = join(dirs.server.configDir, 'projects', slug(serverCwd), `${CLAUDE_ID}.jsonl`);
    const lines = readFileSync(copy, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(lines.map((l) => l.cwd)).toEqual([serverCwd, serverCwd]);
    expect(statSync(copy).mode & 0o777).toBe(0o600);
    // The target tab resumes THAT conversation (agent-resume.ts reads the record).
    expect(readFileSync(join(dirs.server.recordsDir, TO_SID), 'utf8')).toBe(CLAUDE_ID);
  });

  it("falls back to the tab's own uuid under the source cwd's slug", async () => {
    const own = join(dirs.laptop.configDir, 'projects', slug(laptopCwd), `${FROM_SID}.jsonl`);
    mkdirSync(path.dirname(own), { recursive: true });
    writeFileSync(own, transcriptLines(laptopCwd));
    expect(await move()).toMatchObject({ ok: true, claudeSessionId: FROM_SID });
    expect(readFileSync(join(dirs.server.recordsDir, TO_SID), 'utf8')).toBe(FROM_SID);
  });

  it('finds a transcript under a project folder named differently', async () => {
    const odd = join(
      dirs.laptop.configDir,
      'projects',
      'renamed-by-a-newer-cli',
      `${FROM_SID}.jsonl`,
    );
    mkdirSync(path.dirname(odd), { recursive: true });
    writeFileSync(odd, transcriptLines(laptopCwd));
    expect(await move()).toMatchObject({ ok: true, claudeSessionId: FROM_SID });
  });

  it('refuses a transcript past the limit with a reason the dialog shows, and writes nothing', async () => {
    const own = join(dirs.laptop.configDir, 'projects', slug(laptopCwd), `${FROM_SID}.jsonl`);
    mkdirSync(path.dirname(own), { recursive: true });
    // Sparse: stat says 64 MiB + 1, the disk holds nothing.
    writeFileSync(own, '');
    truncateSync(own, MAX_TRANSCRIPT_BYTES + 1);
    expect(await move()).toEqual({
      error: 'The conversation is too large to copy (65 MB, the limit is 64 MB)',
      code: 'EFBIG',
    });
    await expect(fsp.stat(dirs.server.configDir)).rejects.toThrow();
    await expect(fsp.stat(dirs.server.recordsDir)).rejects.toThrow();
  });

  it('says there is no conversation (a code-only move) and writes nothing', async () => {
    expect(await move()).toEqual({ ok: false, reason: 'no-conversation' });
    await expect(fsp.stat(dirs.server.recordsDir)).rejects.toThrow();
  });
});

describe('agentDirsResolver', () => {
  it('asks a host once for its folders and keeps them; this machine needs no ask', async () => {
    const exec = vi.fn(async (_p: string, script: string) => {
      expect(script).toBe(REMOTE_AGENT_DIRS_SCRIPT);
      return { code: 0, stdout: '/home/emmaw/.double0/claude-sessions\n/home/emmaw/.claude\n' };
    });
    const resolve = agentDirsResolver({
      userData: '/Users/emmaw/ud',
      remoteHostOf: (p) => (p.startsWith('/home/') ? 'h1' : null),
      exec,
    });
    expect(await resolve('/home/emmaw/acme')).toEqual({
      recordsDir: '/home/emmaw/.double0/claude-sessions',
      configDir: '/home/emmaw/.claude',
    });
    await resolve('/home/emmaw/acme/.worktree/x');
    expect(exec).toHaveBeenCalledTimes(1);
    expect((await resolve('/Users/emmaw/acme')).recordsDir).toBe(
      join('/Users/emmaw/ud', 'claude-sessions'),
    );
  });

  it('refuses an answer that is not two absolute folders, and asks again next time', async () => {
    const exec = vi
      .fn<(p: string, s: string) => Promise<{ code: number; stdout: string }>>()
      .mockResolvedValueOnce({ code: 0, stdout: 'motd banner\n' })
      .mockResolvedValueOnce({ code: 0, stdout: '/r\n/c\n' });
    const resolve = agentDirsResolver({ userData: '/u', remoteHostOf: () => 'h1', exec });
    await expect(resolve('/home/x')).rejects.toThrow(/agent folders/);
    expect(await resolve('/home/x')).toEqual({ recordsDir: '/r', configDir: '/c' });
  });
});

describe('localMachineName', () => {
  it('drops the .local suffix', () => {
    expect(localMachineName('Emmas-MacBook.local')).toBe('Emmas-MacBook');
    expect(localMachineName('')).toBe('this computer');
  });
});
