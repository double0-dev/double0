import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  HOST_KEY_MAX_BYTES,
  HostKeyStore,
  keyHasPassphrase,
  normalizeKeyText,
  parseFingerprintLine,
  sshKeygenPath,
} from './host-keys';

/**
 * A host's own key against the REAL ssh-keygen: what ssh accepts is ssh's
 * call, so a fake keygen would only test the fake. Keys are made fresh in a
 * scratch folder - nothing of this machine's ~/.ssh is read.
 */
const hasKeygen = (() => {
  try {
    execFileSync('ssh-keygen', ['-?'], { stdio: 'ignore' });
    return true;
  } catch (e) {
    // `-?` exits 1 with usage: present.
    return (e as { status?: number }).status === 1;
  }
})();

const posix = process.platform !== 'win32';
const ID = '3f2b6c1e-8d4a-4f6e-9b1a-2c3d4e5f6a7b';

let scratch: string;
let plainKey: string;
let plainFingerprint: string;
let lockedKey: string;
let otherKey: string;

function makeKey(name: string, passphrase: string): string {
  const path = join(scratch, name);
  execFileSync('ssh-keygen', [
    '-t',
    'ed25519',
    '-N',
    passphrase,
    '-C',
    'emmaw@example.com',
    '-f',
    path,
    '-q',
  ]);
  return path;
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'double0-host-keys-'));
  if (!hasKeygen) return;
  const plain = makeKey('plain', '');
  plainKey = readFileSync(plain, 'utf8');
  plainFingerprint = execFileSync('ssh-keygen', ['-l', '-f', plain]).toString().split(/\s+/)[1];
  lockedKey = readFileSync(makeKey('locked', 'correct horse'), 'utf8');
  otherKey = readFileSync(makeKey('other', ''), 'utf8');
});

afterAll(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

const store = (dir = join(scratch, `store-${Math.random().toString(36).slice(2)}`)) =>
  ({ dir, keys: new HostKeyStore(dir, 'ssh-keygen') }) as const;

describe('the pasted text', () => {
  const pem =
    '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaA==\n-----END OPENSSH PRIVATE KEY-----';

  it('folds CRLF, trims, and ends in the newline OpenSSH requires', () => {
    // A key copied off a web page or a Windows editor: CRLF and no final
    // newline - ssh-keygen reads "invalid format" for either.
    const r = normalizeKeyText(`  \r\n${pem.replace(/\n/g, '\r\n')}  `);
    expect(r).toEqual({ ok: true, text: `${pem}\n` });
  });

  it('names the usual slips instead of a bare "invalid"', () => {
    const cases: [unknown, RegExp][] = [
      ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA emmaw@example.com', /public key/],
      ['PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none', /PuTTY/],
      ['-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaA==', /whole key/],
      ['-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----', /whole key/],
      ['', /Paste/],
      [42, /Paste/],
      [`${pem}\0`, /not a private key/],
      ['x'.repeat(HOST_KEY_MAX_BYTES + 1), /too long/],
    ];
    for (const [raw, error] of cases) {
      const r = normalizeKeyText(raw);
      expect(r.ok, String(raw).slice(0, 40)).toBe(false);
      if (!r.ok) expect(r.error).toMatch(error);
    }
  });

  it('takes the older PEM headers too', () => {
    for (const kind of ['RSA ', 'EC ', '', 'ENCRYPTED ']) {
      const text = `-----BEGIN ${kind}PRIVATE KEY-----\nAAAA\n-----END ${kind}PRIVATE KEY-----`;
      expect(normalizeKeyText(text).ok, kind).toBe(true);
    }
  });
});

describe('ssh-keygen beside ssh', () => {
  it("uses Windows' System32 OpenSSH copy when ssh is that one, PATH otherwise", () => {
    expect(sshKeygenPath('C:\\Windows\\System32\\OpenSSH\\ssh.exe')).toBe(
      'C:\\Windows\\System32\\OpenSSH\\ssh-keygen.exe',
    );
    expect(sshKeygenPath('ssh.exe')).toBe('ssh-keygen.exe');
    expect(sshKeygenPath('ssh')).toBe('ssh-keygen');
    expect(sshKeygenPath('/usr/bin/ssh')).toBe('/usr/bin/ssh-keygen');
  });

  it('reads the fingerprint and type off -l', () => {
    expect(parseFingerprintLine('256 SHA256:PR/fx+B8 emmaw@example.com (ED25519)\n')).toEqual({
      fingerprint: 'SHA256:PR/fx+B8',
      type: 'ED25519',
    });
    expect(parseFingerprintLine('garbage')).toBeNull();
  });
});

describe.skipIf(!hasKeygen)('keeping a key', () => {
  it('keeps a key ssh can read, owner-only, and reports its fingerprint', async () => {
    const { dir, keys } = store();
    const r = await keys.save(ID, plainKey.replace(/\n/g, '\r\n'));
    expect(r).toEqual({
      ok: true,
      fingerprint: plainFingerprint,
      type: 'ED25519',
      encrypted: false,
    });
    const path = keys.pathFor(ID);
    expect(path).toBe(join(dir, ID));
    expect(readFileSync(path!, 'utf8')).toBe(plainKey);
    if (posix) {
      // ssh refuses a key others can read ("UNPROTECTED PRIVATE KEY FILE").
      expect(statSync(path!).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
    // No temporary copy left beside it.
    expect(readdirSync(dir)).toEqual([ID]);
    expect(await keys.info(ID)).toEqual({
      fingerprint: plainFingerprint,
      type: 'ED25519',
      encrypted: false,
    });
  });

  it('keeps a key with a passphrase and says ssh will ask for it', async () => {
    const { keys } = store();
    const r = await keys.save(ID, lockedKey);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.encrypted).toBe(true);
      // A new-format key's public half is in clear: the fingerprint still shows.
      expect(r.fingerprint).toMatch(/^SHA256:/);
    }
    expect((await keys.info(ID))?.encrypted).toBe(true);
  });

  it('refuses text ssh cannot read and leaves the key that was there', async () => {
    const { dir, keys } = store();
    expect((await keys.save(ID, plainKey)).ok).toBe(true);
    const broken =
      '-----BEGIN OPENSSH PRIVATE KEY-----\nbm90IGEga2V5\n-----END OPENSSH PRIVATE KEY-----';
    expect(await keys.save(ID, broken)).toEqual({ ok: false, error: 'ssh cannot read that key' });
    expect(readFileSync(join(dir, ID), 'utf8')).toBe(plainKey);
    expect(readdirSync(dir)).toEqual([ID]);
  });

  it('replaces a key with a newer one, and removes it', async () => {
    const { keys } = store();
    await keys.save(ID, plainKey);
    await keys.save(ID, otherKey);
    expect(readFileSync(keys.pathFor(ID)!, 'utf8')).toBe(otherKey);
    await keys.remove(ID);
    expect(keys.pathFor(ID)).toBeNull();
    expect(await keys.info(ID)).toBeNull();
  });

  it('never builds a path from an id that is not one', async () => {
    const { dir, keys } = store();
    for (const bad of ['../escape', '-i', '', 'a/b']) {
      expect(await keys.save(bad, plainKey)).toEqual({ ok: false, error: 'bad host' });
      expect(keys.pathFor(bad)).toBeNull();
    }
    expect(existsSync(join(dir, '..', 'escape'))).toBe(false);
  });

  it('says so when ssh-keygen is missing rather than blaming the key', async () => {
    const dir = join(scratch, 'no-keygen');
    const keys = new HostKeyStore(dir, join(scratch, 'no-such-ssh-keygen'));
    expect(await keys.save(ID, plainKey)).toEqual({
      ok: false,
      error: 'ssh-keygen is not installed on this computer',
    });
    expect(keys.pathFor(ID)).toBeNull();
  });
});

describe.skipIf(!hasKeygen)('telling a key with a passphrase from one without', () => {
  it('reads the cipher off an OpenSSH key without asking ssh-keygen', () => {
    expect(keyHasPassphrase(plainKey)).toBe(false);
    expect(keyHasPassphrase(lockedKey)).toBe(true);
  });

  it('reads the PEM markers, and calls a short or foreign body unlocked', async () => {
    expect(
      keyHasPassphrase(
        '-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAAA\n-----END ENCRYPTED PRIVATE KEY-----',
      ),
    ).toBe(true);
    expect(
      keyHasPassphrase(
        '-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,00\n\nAAAA\n-----END RSA PRIVATE KEY-----',
      ),
    ).toBe(true);
    expect(
      keyHasPassphrase('-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----'),
    ).toBe(false);
    expect(
      keyHasPassphrase(
        '-----BEGIN OPENSSH PRIVATE KEY-----\nb3Bl\n-----END OPENSSH PRIVATE KEY-----',
      ),
    ).toBe(false);
    const { keys } = store();
    await keys.save(ID, lockedKey);
    expect(keys.hasPassphrase(ID)).toBe(true);
    await keys.save(ID, plainKey);
    expect(keys.hasPassphrase(ID)).toBe(false);
    expect(keys.hasPassphrase('no-such-host')).toBe(false);
  });
});
