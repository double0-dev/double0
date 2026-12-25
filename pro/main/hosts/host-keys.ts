import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

/**
 * A host's own private key (Add host › Authentication › Private key): the
 * key the user pasted or picked, for a server their ssh config and agent do
 * not reach. ssh reads keys from files only, so it lives as
 * `<userData>/hosts/keys/<host id>` (0600, folder 0700) - the same at-rest
 * form as `~/.ssh` and the git integrations' app keys. Pure node, no
 * Electron; the renderer never gets the key back, only its fingerprint.
 *
 * A host with a key connects with `-i <file> -o IdentitiesOnly=yes -o
 * IdentityAgent=none` (ssh-argv.ts): an agent holding many keys would
 * otherwise spend the server's MaxAuthTries before the right one.
 */

/** A pasted key past this is not a key (an RSA 16384 one is ~13 KB). */
export const HOST_KEY_MAX_BYTES = 16 * 1024;

const PEM_RE = /^-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----\n[\s\S]+\n-----END \1PRIVATE KEY-----$/;

export type KeyTextCheck = { ok: true; text: string } | { ok: false; error: string };

/**
 * The shape a pasted key must have before ssh-keygen sees it: CRLF folded,
 * surrounding space trimmed, ending in the newline OpenSSH requires. Answers
 * the common slips (the public half, a PuTTY file) in words.
 */
export function normalizeKeyText(raw: unknown): KeyTextCheck {
  if (typeof raw !== 'string') return { ok: false, error: 'Paste a private key' };
  if (Buffer.byteLength(raw) > HOST_KEY_MAX_BYTES) {
    return { ok: false, error: 'That is too long to be a private key' };
  }
  const text = raw.replace(/\r\n?/g, '\n').trim();
  if (!text) return { ok: false, error: 'Paste a private key' };
  if (text.includes('\0')) return { ok: false, error: 'That is not a private key' };
  if (/^(ssh-|ecdsa-|sk-)[a-z0-9@.-]+ AAAA/.test(text)) {
    return {
      ok: false,
      error: 'That is the public key - paste the private one (the file without .pub)',
    };
  }
  if (text.startsWith('PuTTY-User-Key-File')) {
    return {
      ok: false,
      error: 'That is a PuTTY key - export it as OpenSSH in PuTTYgen first',
    };
  }
  if (!PEM_RE.test(text)) {
    return {
      ok: false,
      error: 'Paste the whole key, from -----BEGIN to the -----END line',
    };
  }
  return { ok: true, text: `${text}\n` };
}

/**
 * Whether a key file asks for a passphrase, read off the file itself (no
 * ssh-keygen, so the manager can ask synchronously on a failed connect):
 * the OpenSSH format names its cipher right after the magic (`none` = no
 * passphrase), PEM marks it in a header or in the label.
 */
export function keyHasPassphrase(text: string): boolean {
  if (/-----BEGIN ENCRYPTED PRIVATE KEY-----/.test(text)) return true;
  if (/^Proc-Type:\s*4,\s*ENCRYPTED/m.test(text)) return true;
  const m = /-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]*?)-----END OPENSSH PRIVATE KEY-----/.exec(
    text,
  );
  if (!m) return false;
  const body = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
  const magic = 'openssh-key-v1\0';
  if (body.length < magic.length + 4) return false;
  if (body.subarray(0, magic.length).toString('latin1') !== magic) return false;
  const len = body.readUInt32BE(magic.length);
  const cipher = body.subarray(magic.length + 4, magic.length + 4 + len).toString('latin1');
  return cipher !== 'none';
}

export type HostKeyInfo = {
  /** `SHA256:…`, or null when ssh-keygen could not read it without the passphrase. */
  fingerprint: string | null;
  /** The key type ssh-keygen named (`ED25519`, `RSA`), when known. */
  type: string | null;
  /** The key has a passphrase: ssh asks for it in the login tab at each connect. */
  encrypted: boolean;
};

export type SaveKeyResult = ({ ok: true } & HostKeyInfo) | { ok: false; error: string };

type Run = (
  file: string,
  args: string[],
) => Promise<{ code: number | null; out: string; err: string }>;

const runDefault: Run = (file, args) =>
  new Promise((resolve) => {
    let out = '';
    let err = '';
    let child;
    try {
      child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      resolve({ code: null, out: '', err: e instanceof Error ? e.message : String(e) });
      return;
    }
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('error', (e) => resolve({ code: null, out, err: err || e.message }));
    child.on('close', (code) => resolve({ code, out, err }));
  });

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

/** `ssh-keygen` beside the ssh binary (Windows' System32\OpenSSH), else on PATH. */
export function sshKeygenPath(sshPath: string): string {
  const m = /^(.*[\\/])ssh(\.exe)?$/i.exec(sshPath);
  if (m) return `${m[1]}ssh-keygen${m[2] ?? ''}`;
  return /\.exe$/i.test(sshPath) ? 'ssh-keygen.exe' : 'ssh-keygen';
}

/** `256 SHA256:abc… comment (ED25519)` → fingerprint + type. */
export function parseFingerprintLine(line: string): { fingerprint: string; type: string } | null {
  const m = /^\d+\s+(SHA256:\S+)\s.*\(([A-Z0-9-]+)\)\s*$/.exec(line.trim());
  return m ? { fingerprint: m[1], type: m[2] } : null;
}

export class HostKeyStore {
  private readonly run: Run;

  constructor(
    private readonly dir: string,
    private readonly keygen: string,
    run?: Run,
  ) {
    this.run = run ?? runDefault;
  }

  /** The key file for argv building, or null when the host has none. */
  pathFor(hostId: string): string | null {
    if (!ID_RE.test(hostId)) return null;
    const path = join(this.dir, hostId);
    return existsSync(path) ? path : null;
  }

  /**
   * Check and keep a host's key. The text is written to a temporary 0600
   * file first and ssh-keygen must read it there (`-y` with an empty
   * passphrase; "incorrect passphrase" = a good key with one) - only then
   * does it replace the host's key. A refused key leaves the old one.
   */
  async save(hostId: string, raw: unknown): Promise<SaveKeyResult> {
    if (!ID_RE.test(hostId)) return { ok: false, error: 'bad host' };
    const checked = normalizeKeyText(raw);
    if (!checked.ok) return checked;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700).catch(() => undefined);
    const final = join(this.dir, hostId);
    const tmp = `${final}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(tmp, checked.text, { mode: 0o600 });
      await chmod(tmp, 0o600).catch(() => undefined);
      const derived = await this.run(this.keygen, ['-y', '-P', '', '-f', tmp]);
      let encrypted = false;
      if (derived.code !== 0) {
        if (/passphrase/i.test(derived.err)) encrypted = true;
        else if (derived.code === null) {
          return { ok: false, error: 'ssh-keygen is not installed on this computer' };
        } else {
          return { ok: false, error: 'ssh cannot read that key' };
        }
      }
      // A new-format key carries its public half in clear, so -l reads it
      // even with a passphrase; an old PEM one with a passphrase does not.
      const listed = await this.run(this.keygen, ['-l', '-f', tmp]);
      const parsed = listed.code === 0 ? parseFingerprintLine(listed.out) : null;
      await rename(tmp, final);
      return {
        ok: true,
        fingerprint: parsed?.fingerprint ?? null,
        type: parsed?.type ?? null,
        encrypted,
      };
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  /** What Settings shows about a host's key, or null when it has none. */
  async info(hostId: string): Promise<HostKeyInfo | null> {
    const path = this.pathFor(hostId);
    if (!path) return null;
    const listed = await this.run(this.keygen, ['-l', '-f', path]);
    const parsed = listed.code === 0 ? parseFingerprintLine(listed.out) : null;
    const derived = await this.run(this.keygen, ['-y', '-P', '', '-f', path]);
    const encrypted = derived.code !== 0 && /passphrase/i.test(derived.err);
    return { fingerprint: parsed?.fingerprint ?? null, type: parsed?.type ?? null, encrypted };
  }

  /** The kept key asks for a passphrase (only the login tab can answer it). */
  hasPassphrase(hostId: string): boolean {
    const path = this.pathFor(hostId);
    if (!path) return false;
    try {
      return keyHasPassphrase(readFileSync(path, 'utf8'));
    } catch {
      return false;
    }
  }

  /** Remove host / switching back to "My ssh setup". */
  async remove(hostId: string): Promise<void> {
    if (!ID_RE.test(hostId)) return;
    await rm(join(this.dir, hostId), { force: true });
  }
}
