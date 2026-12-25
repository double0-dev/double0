#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain ESM
   build script, no type annotations; the pure helpers are covered by
   pro/main/release-tooling/release-feed-script.test.ts */
// Check a draft release and write its releases.json (pro/docs/deploy.md).
//
//   node scripts/release-feed.mjs --version 0.9.0 --dir release \
//     --base https://github.com/<owner>/<repo>/releases/download/v0.9.0 --notes releases/0.9.0.md
//
// `--dir` holds the release's own latest*.yml and `assets.json`, the names and
// sizes GitHub reports. Refuses a draft an app could not update from: a
// platform missing, a yml of another version, a file a yml names that is not
// there or has another size. The document it writes is what
// pro/main/updater/releases-feed.ts reads (notes and date). Pure helpers are
// exported for the tests.
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isMain } from './is-main.mjs';

/** Minimal parser for electron-builder's latest*.yml: version, releaseDate, files[]. */
export function parseLatestYml(text) {
  const lines = text.split(/\r?\n/);
  const out = { version: null, releaseDate: null, files: [] };
  let inFiles = false;
  let current = null;
  for (const raw of lines) {
    const line = raw.replace(/\s+#.*$/, '');
    if (!line.trim()) continue;
    const top = /^(\w+):\s*(.*)$/.exec(line);
    if (top && !/^\s/.test(line)) {
      inFiles = top[1] === 'files';
      current = null;
      if (top[1] === 'version') out.version = unquote(top[2]);
      if (top[1] === 'releaseDate') out.releaseDate = unquote(top[2]);
      continue;
    }
    if (!inFiles) continue;
    const item = /^\s*-\s+(\w+):\s*(.*)$/.exec(line);
    if (item) {
      current = {};
      out.files.push(current);
      current[item[1]] = unquote(item[2]);
      continue;
    }
    const kv = /^\s+(\w+):\s*(.*)$/.exec(line);
    if (kv && current) current[kv[1]] = unquote(kv[2]);
  }
  for (const f of out.files) if (f.size != null) f.size = Number(f.size);
  return out;
}

function unquote(v) {
  const s = String(v ?? '').trim();
  return s.replace(/^['"]|['"]$/g, '');
}

/** `- bullet` lines of a release-notes Markdown file → string[]. */
export function parseNotes(markdown) {
  return markdown
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[-*]\s+/.test(l))
    .map((l) => l.replace(/^[-*]\s+/, '').trim())
    .filter(Boolean);
}

const ARCH_RE = /[-_.](arm64|x64|universal)(?=[-_.]|$)/i;

/** Classify a yml file entry into the feed's per-platform list (or null for updater-only artifacts). */
export function classifyFile(name) {
  const lower = name.toLowerCase();
  const arch = ARCH_RE.exec(name)?.[1]?.toLowerCase();
  if (lower.endsWith('.dmg')) return { platform: 'mac', arch: arch ?? 'x64' };
  if (lower.endsWith('.exe')) return { platform: 'windows', arch: arch ?? 'x64' };
  if (lower.endsWith('.appimage'))
    return { platform: 'linux', arch: arch ?? 'x64', kind: 'AppImage' };
  if (lower.endsWith('.deb')) return { platform: 'linux', arch: arch ?? 'x64', kind: 'deb' };
  // .zip (mac updater payload) and .blockmap stay out of the user-facing list.
  return null;
}

/** Build one release entry from the parsed yml documents of every platform. */
export function buildRelease({ version, date, notes, ymls, base }) {
  const files = { mac: [], windows: [], linux: [] };
  const seen = new Set();
  for (const yml of ymls) {
    for (const f of yml.files ?? []) {
      const name = String(f.url ?? '')
        .split('/')
        .pop();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const cls = classifyFile(name);
      if (!cls) continue;
      const entry = {
        name,
        url: `${base.replace(/\/+$/, '')}/${encodeURIComponent(name)}`,
        size: f.size ?? null,
        sha512: f.sha512 ?? null,
        arch: cls.arch,
      };
      if (cls.kind) entry.kind = cls.kind;
      files[cls.platform].push(entry);
    }
  }
  return { version, date, notes, files };
}

/** The yml each platform's app reads, and what it must list. */
export const PLATFORM_YMLS = {
  'latest-mac.yml': ['-arm64.dmg', '-x64.dmg', '-arm64.zip', '-x64.zip'],
  'latest.yml': ['-setup.exe'],
  'latest-linux.yml': ['.AppImage', '.deb'],
};

/** Why a draft may not go live. `ymls`: file name -> text; `assets`: `{ name, size, state }`. Empty = fine. */
export function draftProblems({ version, ymls, assets }) {
  const problems = [];
  const sizes = new Map(assets.map((a) => [a.name, a.size]));
  // An interrupted upload leaves an asset that is listed but cannot be downloaded.
  for (const a of assets) {
    if (a.state !== undefined && a.state !== 'uploaded')
      problems.push(`${a.name} did not finish uploading`);
  }
  for (const [name, wanted] of Object.entries(PLATFORM_YMLS)) {
    if (!(name in ymls)) {
      problems.push(`${name} is missing`);
      continue;
    }
    const yml = parseLatestYml(ymls[name]);
    if (yml.version !== version) problems.push(`${name} is of ${yml.version}, not ${version}`);
    const listed = yml.files.map((f) =>
      String(f.url ?? '')
        .split('/')
        .pop(),
    );
    for (const suffix of wanted) {
      if (!listed.some((f) => f.endsWith(suffix))) problems.push(`${name} lists no *${suffix}`);
    }
    for (const [i, file] of listed.entries()) {
      const size = sizes.get(file);
      if (size === undefined) problems.push(`${name} names ${file}, which is not in the release`);
      else if (size !== yml.files[i].size)
        problems.push(`${file} is ${size} bytes, ${name} says ${yml.files[i].size}`);
      if (!yml.files[i].sha512) problems.push(`${name} has no checksum for ${file}`);
    }
  }
  return problems;
}

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

export function main() {
  const version = arg('version');
  const dir = arg('dir');
  const base = arg('base');
  const notesPath = arg('notes');
  if (!version || !dir || !base) {
    console.error('usage: release-feed.mjs --version X --dir <folder> --base URL [--notes file]');
    process.exit(2);
  }
  const ymls = Object.fromEntries(
    readdirSync(dir)
      .filter((f) => /^latest.*\.yml$/.test(f))
      .map((f) => [f, readFileSync(join(dir, f), 'utf8')]),
  );
  const assets = JSON.parse(readFileSync(join(dir, 'assets.json'), 'utf8'));
  const problems = draftProblems({ version, ymls, assets });
  if (problems.length > 0) {
    for (const p of problems) console.error(`✖ ${p}`);
    process.exit(1);
  }
  const parsed = Object.values(ymls).map(parseLatestYml);
  const notes =
    notesPath && existsSync(notesPath) ? parseNotes(readFileSync(notesPath, 'utf8')) : [];
  const date = (parsed.find((y) => y.releaseDate)?.releaseDate ?? new Date().toISOString()).slice(
    0,
    10,
  );
  const release = buildRelease({ version, date, notes, ymls: parsed, base });
  const feed = { schemaVersion: 1, updatedAt: new Date().toISOString(), releases: [release] };
  writeFileSync(join(dir, 'releases.json'), `${JSON.stringify(feed, null, 2)}\n`);
  console.log(`✔ v${version}: every platform is there, ${notes.length} note(s)`);
}

if (isMain(import.meta.url)) main();
