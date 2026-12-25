import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  batchArgv,
  bridgeArgv,
  classifyStderr,
  controlPathLayout,
  daemonCommand,
  interactiveArgv,
  isValidPort,
  isValidTarget,
  loginShellLine,
  masterExitArgv,
  remoteMessage,
  resolveSshPath,
  shQuote,
  shellLine,
} from './ssh-argv';

const host = { target: 'build-box', port: null };
const CP = '/tmp/double0-ssh-abc/%C';

describe('the target guard', () => {
  it('takes an alias, user@host and an IPv6 literal after the @', () => {
    for (const t of [
      'build-box',
      'emmaw@build-box',
      'emmaw@10.0.0.4',
      'emmaw@fe80::1',
      'a.b_c-d',
    ]) {
      expect(isValidTarget(t), t).toBe(true);
    }
  });

  it('refuses anything ssh could read as an option or a second argument', () => {
    // `-oProxyCommand=…` would run a local command; a space would split the argv.
    for (const t of [
      '-oProxyCommand=touch /tmp/x',
      '-p',
      'build box',
      'emmaw@-host',
      '',
      '@host',
      'a;b',
      'a$(b)',
    ]) {
      expect(isValidTarget(t), t).toBe(false);
    }
    expect(isValidTarget(42)).toBe(false);
  });

  it('takes ports 1 to 65535 only', () => {
    expect(isValidPort(22)).toBe(true);
    expect(isValidPort(65535)).toBe(true);
    for (const p of [0, 65536, 22.5, '22', -1, Number.NaN])
      expect(isValidPort(p), String(p)).toBe(false);
  });

  it('throws building an argv for a bad target or port rather than passing it on', () => {
    expect(() =>
      batchArgv({ target: '-oProxyCommand=x', port: null }, 'true', { controlPath: null }),
    ).toThrow();
    expect(() =>
      batchArgv({ target: 'build-box', port: 0 }, 'true', { controlPath: null }),
    ).toThrow();
  });
});

describe('the bridge argv', () => {
  it('is batch, no tty, our keepalives, the master on POSIX, -- before the target', () => {
    const argv = bridgeArgv(host, '0.6.4-abcdef123456', { controlPath: CP });
    expect(argv.slice(0, 1)).toEqual(['-T']);
    expect(argv).toEqual(
      expect.arrayContaining([
        'BatchMode=yes',
        'ConnectTimeout=20',
        'ServerAliveInterval=15',
        'ServerAliveCountMax=3',
        'ClearAllForwardings=yes',
        'ControlMaster=auto',
        `ControlPath=${CP}`,
        'ControlPersist=10m',
      ]),
    );
    const dd = argv.indexOf('--');
    expect(argv[dd + 1]).toBe('build-box');
    // The remote command is ONE argument after the target.
    expect(argv.length).toBe(dd + 3);
    expect(argv[dd + 2]).toMatch(/^sh -lc '/);
    expect(argv[dd + 2]).toContain('runtime/0.6.4-abcdef123456"/node');
    expect(argv[dd + 2]).toContain('daemon-remote.js connect --build 0.6.4-abcdef123456');
  });

  it('carries -p before the -- and no master options on Windows (controlPath null)', () => {
    const argv = bridgeArgv({ target: 'emmaw@build-box', port: 2222 }, 'b', { controlPath: null });
    expect(argv.join(' ')).not.toContain('ControlMaster');
    const p = argv.indexOf('-p');
    expect(argv[p + 1]).toBe('2222');
    expect(p).toBeLessThan(argv.indexOf('--'));
  });

  it("names another build's socket for a drain bridge, quoted", () => {
    const argv = bridgeArgv(host, 'b', { controlPath: null, socketName: 'daemon-v1-old.sock' });
    expect(argv[argv.length - 1]).toContain(`'\\''--socket-name'\\'' '\\''daemon-v1-old.sock'\\''`);
  });

  it('honours DOUBLE0_HOME on the host and sanitises the build into the path', () => {
    const cmd = daemonCommand('0.6.4/../../x', 'start');
    expect(cmd).toContain('DOUBLE0_HOME:-$HOME/.double0');
    expect(cmd).not.toContain('../');
  });
});

describe('the agent forward run', () => {
  const forward = {
    remoteSock: '/home/emmaw/.double0/agent/agent-0123abcd.sock',
    localSock: '/private/tmp/com.apple.launchd.x/Listeners',
  };

  it('drops ClearAllForwardings (it would clear our -R too) and fails on a refused forward', () => {
    const argv = bridgeArgv(host, '0.6.4-abcdef123456', { controlPath: CP, agentForward: forward });
    expect(argv).not.toContain('ClearAllForwardings=yes');
    expect(argv).toContain('ExitOnForwardFailure=yes');
    const r = argv.indexOf('-R');
    expect(argv[r + 1]).toBe(`${forward.remoteSock}:${forward.localSock}`);
    // Options before the target, the forward included.
    expect(r).toBeLessThan(argv.indexOf('--'));
    // Its own connection, never the shared master: a -R a mux client asks for
    // is held by the master past the run, and nothing revokes it.
    expect(argv).toEqual(expect.arrayContaining(['ControlMaster=no', 'ControlPath=none']));
    expect(argv).not.toContain(`ControlPath=${CP}`);
    expect(argv).not.toContain('ControlMaster=auto');
    // Every other run keeps the clearing.
    expect(bridgeArgv(host, '0.6.4-abcdef123456', { controlPath: CP })).toContain(
      'ClearAllForwardings=yes',
    );
  });

  it('refuses a socket path the -R grammar would split', () => {
    expect(() =>
      bridgeArgv(host, 'b', { controlPath: null, agentForward: { ...forward, localSock: '/a:b' } }),
    ).toThrow(/agent forward/);
    expect(() =>
      bridgeArgv(host, 'b', { controlPath: null, agentForward: { ...forward, remoteSock: 'rel' } }),
    ).toThrow(/agent forward/);
  });

  it('classifies a refused forward only for a run that asked for one', () => {
    const err = 'Warning: remote port forwarding failed for listen path /x';
    expect(classifyStderr(err, { exitCode: 255, forwarding: true })).toBe('forward-refused');
    expect(classifyStderr(err, { exitCode: 255 })).toBe('unknown');
  });
});

describe('the interactive login argv', () => {
  it('becomes the master on POSIX and never spells the marker it waits for', () => {
    const argv = interactiveArgv(host, { controlPath: CP });
    expect(argv).toEqual(expect.arrayContaining(['ControlMaster=yes', `ControlPath=${CP}`]));
    expect(argv).not.toContain('BatchMode=yes');
    const line = shellLine('ssh', argv);
    // A shell that shows its typed line must not match the marker early.
    expect(line).not.toContain('double0-ok');
    expect(line).toContain('double0-%s');
  });

  it('gives the master its own keepalives and connect timeout, never BatchMode or -T', () => {
    // Every bridge is a mux client of this master: without keepalives a master
    // on a dead connection hangs them all (a password login cannot re-make it).
    const argv = interactiveArgv(host, { controlPath: CP });
    expect(argv).toEqual(
      expect.arrayContaining([
        'ConnectTimeout=20',
        'ServerAliveInterval=15',
        'ServerAliveCountMax=3',
      ]),
    );
    expect(argv).not.toContain('-T');
    expect(argv.indexOf('ServerAliveInterval=15')).toBeLessThan(argv.indexOf('--'));
  });

  it('only proves the credentials on Windows', () => {
    expect(interactiveArgv(host, { controlPath: null })).toEqual(
      expect.arrayContaining(['ControlMaster=no']),
    );
  });

  it('ends a master with -O exit', () => {
    expect(masterExitArgv(host, CP)).toEqual([
      '-o',
      `ControlPath=${CP}`,
      '-O',
      'exit',
      '--',
      'build-box',
    ]);
  });
});

describe('the ControlPath layout', () => {
  it("uses <userData>/ssh when the socket path fits, with ssh's temporary suffix counted", () => {
    const short = controlPathLayout({
      userData: '/u',
      platform: 'linux',
      shortTmpDir: '/tmp',
      join,
    });
    expect(short).toEqual({ dir: '/u/ssh', path: '/u/ssh/%C' });
  });

  it('moves to /tmp/double0-ssh-<hash> when userData is long (a Mac)', () => {
    const userData = '/Users/emmaw/Library/Application Support/double0-desktop-dev';
    const layout = controlPathLayout({ userData, platform: 'darwin', shortTmpDir: '/tmp', join })!;
    expect(layout.dir).toMatch(/^\/tmp\/double0-ssh-[0-9a-f]{12}$/);
    expect(layout.path).toBe(`${layout.dir}/%C`);
    // %C (40) + the temporary suffix (17) still fits the kernel cap.
    expect(Buffer.byteLength(layout.dir) + 1 + 40 + 17).toBeLessThanOrEqual(100);
  });

  it('is null on Windows (no ControlMaster there)', () => {
    expect(
      controlPathLayout({ userData: 'C:\\u', platform: 'win32', shortTmpDir: '/tmp', join }),
    ).toBeNull();
  });
});

describe('the failure classes', () => {
  it('reads auth failures', () => {
    for (const line of [
      'emmaw@build-box: Permission denied (publickey).',
      'Host key verification failed.',
      '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @',
      'Received disconnect from 10.0.0.4: Too many authentication failures',
      'Authentication failed.',
    ]) {
      expect(classifyStderr(line, { exitCode: 255 }), line).toBe('auth');
    }
  });

  it('reads an unreachable host', () => {
    for (const line of [
      'ssh: Could not resolve hostname build-box: nodename nor servname provided',
      'ssh: connect to host build-box port 22: Connection refused',
      'ssh: connect to host build-box port 22: Operation timed out',
      'ssh: connect to host build-box port 22: Connection timed out',
      'ssh: connect to host build-box port 22: No route to host',
      'ssh: connect to host build-box port 22: Network is unreachable',
      'Connection closed by 10.0.0.4 port 22',
      'kex_exchange_identification: read: Connection reset by peer',
    ]) {
      expect(classifyStderr(line, { exitCode: 255 }), line).toBe('unreachable');
    }
  });

  it('reads a missing runtime, by its path or a shell that could not find it', () => {
    expect(
      classifyStderr('sh: 1: /home/emmaw/.double0/runtime/b/node: not found', { exitCode: 127 }),
    ).toBe('runtime-missing');
    expect(
      classifyStderr('exec: /home/emmaw/.double0/runtime/b/node: No such file or directory', {
        exitCode: 2,
      }),
    ).toBe('runtime-missing');
    expect(classifyStderr('', { exitCode: 127 })).toBe('runtime-missing');
  });

  it('reads a refused agent forward only when one was asked for', () => {
    const line =
      'Warning: remote port forwarding failed for listen path /home/emmaw/.double0/agent/agent.sock';
    expect(classifyStderr(line, { exitCode: 255, forwarding: true })).toBe('forward-refused');
    expect(classifyStderr('administratively prohibited', { exitCode: 255, forwarding: true })).toBe(
      'forward-refused',
    );
    expect(classifyStderr('administratively prohibited', { exitCode: 255 })).toBe('unknown');
  });

  it('lets the remote daemon speak for itself, over every other class', () => {
    const text = 'Permission denied\ndouble0-remote: socket: connect ECONNREFUSED /x.sock\n';
    expect(classifyStderr(text, { exitCode: 2 })).toBe('remote');
    expect(remoteMessage(text)).toBe('socket: connect ECONNREFUSED /x.sock');
  });

  it('leaves anything else unknown', () => {
    expect(classifyStderr('something odd', { exitCode: 1 })).toBe('unknown');
  });
});

describe('quoting and the ssh binary', () => {
  it('quotes a value for a POSIX shell, single quotes included', () => {
    expect(shQuote("it's")).toBe(`'it'\\''s'`);
    expect(shellLine('ssh', ['-o', 'ControlPath=/tmp/x/%C', '--', 'build-box', 'sh -c x'])).toBe(
      `ssh -o ControlPath=/tmp/x/%C -- build-box 'sh -c x'`,
    );
  });

  it('is ssh on PATH, and the system OpenSSH on Windows when it is there', () => {
    expect(resolveSshPath('darwin', {}, () => true)).toBe('ssh');
    expect(resolveSshPath('win32', { SystemRoot: 'C:\\Windows' }, () => true)).toBe(
      'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
    );
    expect(resolveSshPath('win32', {}, () => false)).toBe('ssh.exe');
  });
});

/** How ssh.exe reads a cmd.exe line back into argv (the C runtime's rules, no `\"` here). */
function cmdArgv(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
}

/** How PowerShell reads `& 'a' 'b' …` (single-quoted words, `''` is one quote). */
function pwshArgv(line: string): string[] {
  expect(line.startsWith('& ')).toBe(true);
  return [...line.slice(2).matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, "'"));
}

describe('the login line for the local shell', () => {
  const SSH = 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';
  const keyed = {
    target: 'emmaw@build-box',
    port: 2222,
    identityFile: 'C:\\Users\\Emma Wilson\\AppData\\Roaming\\double0-desktop\\hosts\\keys\\h1',
  };

  it('stays the POSIX line off Windows', () => {
    const argv = interactiveArgv(host, { controlPath: CP });
    expect(loginShellLine('ssh', argv, { platform: 'linux', shell: '/bin/bash' })).toBe(
      shellLine('ssh', argv),
    );
  });

  // A POSIX-quoted line was a bare string to PowerShell and broken words to
  // cmd.exe: no Windows login tab ever ran ssh.
  it('hands cmd.exe every argument intact, the remote command as one word', () => {
    const argv = interactiveArgv(keyed, { controlPath: null });
    const line = loginShellLine(SSH, argv, {
      platform: 'win32',
      shell: 'C:\\Windows\\system32\\cmd.exe',
    });
    expect(line.startsWith(`${SSH} `)).toBe(true);
    expect(cmdArgv(line)).toEqual([SSH, ...argv]);
    expect(line).not.toContain('double0-ok');
  });

  it('hands PowerShell every argument intact, `--` included', () => {
    const argv = interactiveArgv(keyed, { controlPath: null });
    for (const shell of ['powershell.exe', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe']) {
      const line = loginShellLine(SSH, argv, { platform: 'win32', shell });
      expect(pwshArgv(line)).toEqual([SSH, ...argv]);
      expect(line).toContain(" '--' ");
    }
  });

  it('refuses a word with a double quote rather than run it mangled', () => {
    expect(() =>
      loginShellLine(SSH, ['--', 'build-box', 'say "hi"'], { platform: 'win32', shell: 'cmd.exe' }),
    ).toThrow();
  });
});

describe("a host's own key", () => {
  const keyed = {
    target: 'emmaw@203.0.113.7',
    port: 2222,
    identityFile: '/Users/emmaw/Library/Application Support/double0-desktop/hosts/keys/abc',
  };

  it('offers only that key, on every run that authenticates', () => {
    // An agent with many keys (a password manager's) would spend the
    // server's MaxAuthTries before the right one: IdentitiesOnly + no agent.
    // And a refused key ends the run - no password prompt after it.
    const opts = [
      '-i',
      keyed.identityFile,
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'IdentityAgent=none',
      '-o',
      'PasswordAuthentication=no',
      '-o',
      'KbdInteractiveAuthentication=no',
    ];
    const runs = [
      batchArgv(keyed, 'true', { controlPath: CP }),
      bridgeArgv(keyed, '0.6.0-abc', { controlPath: CP }),
      interactiveArgv(keyed, { controlPath: CP }),
    ];
    for (const argv of runs) {
      const at = argv.indexOf('-i');
      expect(argv.slice(at, at + opts.length)).toEqual(opts);
      // Before the `--` that ends ssh's options.
      expect(at).toBeLessThan(argv.indexOf('--'));
    }
  });

  it("adds nothing for a host on the user's own ssh setup", () => {
    for (const h of [host, { ...host, identityFile: null }]) {
      const argv = batchArgv(h, 'true', { controlPath: CP });
      expect(argv).not.toContain('-i');
      expect(argv.join(' ')).not.toContain('IdentitiesOnly');
      // The user's own setup keeps password / MFA logins.
      expect(argv.join(' ')).not.toContain('PasswordAuthentication');
    }
  });

  it("escapes % so ssh's token expansion leaves the path alone", () => {
    const argv = batchArgv({ ...host, identityFile: '/tmp/100%real/key' }, 'true', {
      controlPath: null,
    });
    expect(argv[argv.indexOf('-i') + 1]).toBe('/tmp/100%%real/key');
  });

  it('throws for a relative or multi-line key path rather than passing it on', () => {
    for (const bad of ['keys/abc', '-oProxyCommand=x', '/tmp/a\nb', '']) {
      expect(() =>
        batchArgv({ ...host, identityFile: bad }, 'true', { controlPath: null }),
      ).toThrow(/identity file/);
    }
  });

  it('quotes the path in the login line (Application Support has a space)', () => {
    const line = shellLine('ssh', interactiveArgv(keyed, { controlPath: null }));
    expect(line).toContain(`-i '${keyed.identityFile}'`);
  });
});
