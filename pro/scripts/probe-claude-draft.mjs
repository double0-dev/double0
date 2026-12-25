#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain ESM, run by hand */
/**
 * Probe the headless Claude Code run behind the Draft buttons
 * (pro/main/ship/draft-cli.ts) against
 * the CLI installed here - re-run it after every Claude Code update, before a
 * release. It bundles the app's own modules (the argv from `claudeDraftArgs`,
 * the prompt from `commitDraftPrompt`, the readers `readClaudeResult` and
 * `parseCommitDraft`), so it checks exactly what the app sends, never a copy.
 *
 *   node pro/scripts/probe-claude-draft.mjs              # --help check + one draft (one small API call)
 *   node pro/scripts/probe-claude-draft.mjs --help-only  # flags only, no API call
 *   node pro/scripts/probe-claude-draft.mjs --model sonnet
 *
 * 1. `claude --version`, and every flag of the argv looked up in `claude --help`
 *    (a renamed or dropped flag makes every draft fail).
 * 2. One commit draft of a small made-up patch, run as the app runs it: from a
 *    fresh temp folder (no CLAUDE.md, no project settings), prompt on stdin,
 *    `DOUBLE0_STATUS_OWNER=draft`, under this shell's own Claude login. It
 *    reports the time, the tokens the JSON result counts, the app's reading of
 *    the answer, and whether a session file was left behind
 *    (`--no-session-persistence` should leave none).
 *
 * Exits 1 on any failure. Runs inside a Claude Code session too (CLAUDECODE
 * is stripped for the child).
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const helpOnly = args.includes('--help-only');
const model = args.includes('--model') ? args[args.indexOf('--model') + 1] : null;

let failed = false;
/** @param {string} msg */
function ok(msg) {
  console.log(`  ok    ${msg}`);
}
/** @param {string} msg */
function bad(msg) {
  failed = true;
  console.log(`  FAIL  ${msg}`);
}

// The app's modules, bundled with main's path alias.
const work = mkdtempSync(join(tmpdir(), 'double0-draft-probe-'));
const entry = join(work, 'entry.ts');
const out = join(work, 'probe.mjs');
const shipDir = join(ROOT, 'pro/main/ship');
writeFileSync(
  entry,
  [
    `export { claudeDraftArgs, readClaudeResult, DEFAULT_DRAFT_MODEL } from ${JSON.stringify(join(shipDir, 'draft-cli.ts'))};`,
    `export { commitDraftPrompt } from ${JSON.stringify(join(shipDir, 'draft-prompt.ts'))};`,
    `export { parseCommitDraft } from ${JSON.stringify(join(shipDir, 'draft-parse.ts'))};`,
    `export { STATUS_OWNER_ENV } from ${JSON.stringify(join(ROOT, 'src/main/claude-status-hooks.ts'))};`,
  ].join('\n'),
);
await build({
  entryPoints: [entry],
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  logLevel: 'error',
  alias: { '@main': join(ROOT, 'src/main') },
  external: ['electron', '@electron-toolkit/utils'],
});
const app = await import(pathToFileURL(out).href);
const argv = app.claudeDraftArgs(model ?? app.DEFAULT_DRAFT_MODEL);

const env = { ...process.env };
delete env.CLAUDECODE;
delete env.CLAUDE_CODE_ENTRYPOINT;

console.log('Claude Code');
const version = spawnSync('claude', ['--version'], { env, encoding: 'utf8', timeout: 20_000 });
if (version.status !== 0) {
  bad('`claude --version` failed - is Claude Code on PATH?');
  process.exit(1);
}
ok(version.stdout.trim());

console.log('\nThe argv the app sends');
console.log(`  claude ${argv.map((a) => (a === '' ? '""' : a)).join(' ')}`);
const help =
  spawnSync('claude', ['--help'], { env, encoding: 'utf8', timeout: 20_000 }).stdout ?? '';
for (const flag of argv.filter((a) => a.startsWith('--'))) {
  if (new RegExp(`(^|[\\s,])${flag.replace(/[-]/g, '\\-')}(?=[\\s,=<]|$)`, 'm').test(help))
    ok(`${flag} is in --help`);
  else bad(`${flag} is not in --help - renamed or dropped?`);
}

if (!helpOnly && !failed) {
  console.log('\nOne commit draft (one small API call)');
  const patch = [
    'diff --git a/src/builds/filters.ts b/src/builds/filters.ts',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/builds/filters.ts',
    '@@ -0,0 +1,5 @@',
    "+export type Filter = 'all' | 'running' | 'passed' | 'failed';",
    "+let current: Filter = 'all';",
    '+export function setFilter(next: Filter): void {',
    '+  current = next;',
    '+}',
  ].join('\n');
  const prompt = app.commitDraftPrompt(`Branch: keep-build-filter\n\n${patch}`, { body: true });
  // The app's own folder for a local draft (draft-ipc.ts): the system temp folder.
  const cwd = tmpdir();
  // Claude Code files a session under projects/<the folder, every / and . a ->.
  const projects = join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
  const ownProject = join(projects, realpathSync(cwd).replace(/[/.]/g, '-'));
  const sessions = () =>
    existsSync(ownProject) ? readdirSync(ownProject).filter((f) => f.endsWith('.jsonl')) : [];
  const before = new Set(sessions());
  const started = Date.now();
  const run = await new Promise((resolve) => {
    const child = spawn('claude', argv, { cwd, env: { ...env, [app.STATUS_OWNER_ENV]: 'draft' } });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), 90_000);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(prompt);
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);

  if (run.code === 0) ok(`exited 0 in ${seconds}s`);
  else bad(`exited ${run.code} in ${seconds}s: ${(run.stderr || run.stdout).trim().slice(0, 300)}`);
  let json = null;
  try {
    json = JSON.parse(run.stdout.trim());
  } catch {
    bad('stdout is not one JSON object - did --output-format change?');
  }
  if (json) {
    const u = json.usage ?? {};
    const tokens =
      (u.input_tokens ?? 0) +
      (u.cache_read_input_tokens ?? 0) +
      (u.cache_creation_input_tokens ?? 0);
    ok(`result JSON: type=${json.type} subtype=${json.subtype} is_error=${json.is_error}`);
    console.log(
      `        ~${tokens} input tokens, ${u.output_tokens ?? '?'} output, model ${Object.keys(json.modelUsage ?? {}).join(', ') || '?'}`,
    );
    if (tokens > 20_000)
      bad(`the run read ${tokens} tokens - tools, settings or MCP servers loaded after all?`);
  }
  const answer = app.readClaudeResult(run.stdout, run.stderr);
  if ('error' in answer)
    bad(`the app reads: ${answer.error}${answer.code ? ` (${answer.code})` : ''}`);
  else {
    const draft = app.parseCommitDraft(answer.text);
    if ('error' in draft) bad(`the app's parser refuses the answer: ${draft.error}`);
    else {
      ok(`summary: ${draft.summary}`);
      if (draft.description)
        console.log(`        ${draft.description.split('\n').join('\n        ')}`);
    }
  }
  // The CLI makes an empty memory folder for the project it ran in (once - the
  // app always runs from the same folder); a transcript would be a .jsonl.
  const left = sessions().filter((f) => !before.has(f));
  if (left.length)
    bad(
      `a session was saved (${join(ownProject, left[0])}) - --no-session-persistence no longer holds?`,
    );
  else ok('no session saved');
}

rmSync(work, { recursive: true, force: true });
console.log(failed ? '\nFAILED' : '\nall checks passed');
process.exit(failed ? 1 : 0);
