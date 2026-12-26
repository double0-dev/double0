#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain ESM
   build script, no type annotations; typed for consumers in publish-check.d.mts */
// What must never be in this repository, which is public:
//
//
//   1. a denied name - the maintainer's own list, kept outside the repository
//      (`DENYLIST`; without it the other three are checked);
//   2. a machine path (`/Users/<someone>/…`, `/home/<someone>/…`) of anyone but a fixture persona;
//   3. a credential's shape: a provider token, a private key with a body, a
//      cloud key id, a reporting address, a signing certificate;
//   4. a file that holds secrets by its name (`.env`, `*.p8`, ...).
//
//   node scripts/publish-check.mjs            # every tracked file
//   node scripts/publish-check.mjs <folder>   # an unpacked `git archive`
//
// Exit 1 with one line per finding. A finding never prints the value itself.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { isMain } from './is-main.mjs';

/**
 * Home folders that name nobody: the fixture personas' (CLAUDE.md › fixture
 * data - Emma Wilson, James Carter), macOS' shared folder, placeholders.
 */
const FIXTURE_HOME = /^(?:emma[\w-]*|james[\w-]*|Shared|x|me|you|user|name|\.+)$/i;

/** Linux home folders that are a tool's or a CI machine's, not a person's. */
const SYSTEM_HOME = /^(?:linuxbrew|runner|u)$/;

/** Accents folded, lower case - how the hashes are made. */
export function tokenHash(token) {
  const plain = token
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return createHash('sha256').update(plain).digest('hex');
}

/** One `sha256:<tokenHash>` a line; next to the release credentials. */
export const DENYLIST =
  process.env.DOUBLE0_DENYLIST || join(homedir(), '.config/double0/publish-denylist.txt');

/** The maintainer's denylist, or null on any other machine. */
export function readDenylist() {
  return existsSync(DENYLIST) ? parseDenylist(readFileSync(DENYLIST, 'utf8')) : null;
}

/** The hashes of a denylist's text. */
export function parseDenylist(text) {
  return new Set(
    text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('sha256:'))
      .map((line) => line.slice('sha256:'.length).toLowerCase()),
  );
}

/** Every word, hyphenated name and e-mail address (its two halves too), with where it is. */
function tokensOf(text) {
  const out = new Map();
  const add = (token, index) => {
    const key = token.toLowerCase();
    if (!out.has(key)) out.set(key, index);
  };
  const plain = text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  for (const m of plain.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) {
    add(m[0], m.index);
    for (const half of m[0].split('@')) add(half, m.index);
  }
  for (const m of plain.matchAll(/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/g)) {
    add(m[0], m.index);
    // A name joined into a longer one: `acme-releases-prod`, `emmaWilson`.
    const words = m[0].split('-');
    for (let i = 0; i < words.length; i++) {
      for (let j = i + 1; j <= Math.min(words.length, i + 4); j++)
        add(words.slice(i, j).join('-'), m.index);
      for (const part of words[i].split(/(?<=[a-z0-9])(?=[A-Z])/)) add(part, m.index);
    }
  }
  return { plain, tokens: out };
}

const lineAt = (text, index) => text.slice(0, index).split('\n').length;

/**
 * Credential shapes. Each is long enough that a fixture's dummy (`glpat-abc`,
 * key armour around "not a key") never matches; a match is a real one or a
 * fixture that should be shorter.
 */
const SECRETS = [
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g],
  ['a GitLab token', /\bglpat-[A-Za-z0-9_-]{20,}/g],
  ['a cloud key id', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['an API key', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{40,}/g],
  ['an Atlassian token', /\bATATT[A-Za-z0-9_=-]{40,}/g],
  ['a Slack token', /\bxox[abeprs]-[A-Za-z0-9-]{20,}/g],
  ['an npm token', /\bnpm_[A-Za-z0-9]{36}\b/g],
  ['a crash-reporting token', /\bsntry[su]_[A-Za-z0-9_=+/-]{40,}/g],
  ['a reporting address', /https:\/\/[0-9a-f]{32}@[\w.-]+\/\d+/g],
  ['a signed web token', /\beyJ[\w-]{16,}\.eyJ[\w-]{16,}\.[\w-]{16,}/g],
  ['a payment key', /\b[sr]k_live_[A-Za-z0-9]{20,}/g],
  ['a Google API key', /\bAIza[A-Za-z0-9_-]{35}/g],
  [
    'a chat webhook',
    /https:\/\/(?:hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{20,}|(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\/\d{15,}\/[\w-]{40,})/g,
  ],
  // A PKCS#12 file (a signing certificate with its key) as base64.
  ['a certificate with its key', /\bMII[A-Za-z0-9+/]{2}[AQgw]IBAzCC[A-Za-z0-9+/=]{100,}/g],
  [
    'a private key',
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\\nr]*(?:[A-Za-z0-9+/=]{40,}[\s\\nr]*){2,}/g,
  ],
];

/** Findings in one file's text: `{ rule, line, detail }`. */
export function checkText(text, denied = new Set()) {
  const findings = [];
  if (denied.size > 0) {
    const { plain, tokens } = tokensOf(text);
    for (const [token, index] of tokens) {
      if (denied.has(tokenHash(token)))
        findings.push({ rule: 'identity', line: lineAt(plain, index), detail: 'a denied name' });
    }
  }
  // One backslash in prose, two inside a string literal (`'C:\\Users\\<name>'`).
  for (const m of text.matchAll(
    /(?:\/|\\{1,2})Users(?:\/|\\{1,2})([A-Za-z0-9._-]*[A-Za-z0-9_-]|\.+)/g,
  )) {
    if (!FIXTURE_HOME.test(m[1]))
      findings.push({ rule: 'machine path', line: lineAt(text, m.index), detail: 'a home folder' });
  }
  // Not a path's inner part or a URL's (`example.com/home/x`).
  for (const m of text.matchAll(/(?<![\w.~-])\/home\/([A-Za-z0-9._-]*[A-Za-z0-9_-]|\.+)/g)) {
    if (!FIXTURE_HOME.test(m[1]) && !SYSTEM_HOME.test(m[1]))
      findings.push({ rule: 'machine path', line: lineAt(text, m.index), detail: 'a home folder' });
  }
  for (const [detail, pattern] of SECRETS) {
    for (const m of text.matchAll(pattern))
      findings.push({ rule: 'secret', line: lineAt(text, m.index), detail });
  }
  return findings;
}

/** Why a path may not be published, or null. */
export function checkPath(path) {
  const name = path.split('/').pop();
  if (/^\.env(?!\.example$)/.test(name)) return 'an env file';
  if (
    /\.(?:p8|p12|pfx|pem|key|jks|keystore|keychain|keychain-db|mobileprovision|provisionprofile)$/i.test(
      name,
    ) ||
    /^id_(?:rsa|dsa|ecdsa|ed25519)$/.test(name)
  )
    return 'a key file';
  if (/^(?:\.netrc|\.git-credentials|credentials\.json|release\.env)$/.test(name))
    return 'a credentials file';
  if (name === 'auth-session.json' || name === 'settings.local.json') return 'a local file';
  return null;
}

/** Every finding over `files` (paths relative to `root`), as `{ path, rule, line, detail }`. */
export function checkFiles(root, files, denied) {
  const findings = [];
  for (const path of files) {
    const why = checkPath(path);
    if (why) findings.push({ path, rule: 'path', line: 0, detail: why });
    for (const f of checkText(path, denied))
      findings.push({ path, ...f, rule: `name (${f.rule})` });
    // Binary files too: a compiled helper or an image's metadata can carry a
    // home folder or a name.
    const text = readFileSync(join(root, path)).toString('utf8');
    for (const f of checkText(text, denied)) findings.push({ path, ...f });
  }
  return findings;
}

function walk(root, dir = root, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === '.git' || name === 'node_modules') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(root, full, out);
    else out.push(relative(root, full).split(sep).join('/'));
  }
  return out;
}

/** The tracked files that exist, plus new ones not ignored - what a commit could hold. */
export function repositoryFiles(root) {
  const git = (args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      .split('\0')
      .filter(Boolean);
  const gone = new Set(git(['ls-files', '-z', '--deleted']));
  return git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).filter(
    (path) => !gone.has(path),
  );
}

export function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const [folder] = argv;
  const denied = readDenylist();
  const files = folder ? walk(folder) : repositoryFiles(cwd);
  const findings = checkFiles(folder ?? cwd, files, denied ?? new Set());
  for (const f of findings) console.error(`✖ ${f.path}:${f.line}: ${f.rule} - ${f.detail}`);
  if (findings.length === 0)
    console.log(
      `✔ ${files.length} files: nothing that must stay private${denied ? '' : ' (no list of names here)'}`,
    );
  return findings.length > 0 ? 1 : 0;
}

if (isMain(import.meta.url)) {
  process.exit(main());
}
