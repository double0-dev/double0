import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  effectiveStatusLine,
  resolveAgentDir,
  statusLineMap,
  usageCaptureFileName,
} from '../main/usage/agent-usage-model';

/**
 * A pty's usage capture on a remote host: the file our Claude status line writes (`$DOUBLE0_USAGE_FILE`)
 * and the `.statusline` table beside it naming the user's OWN status line per
 * config dir - read from the HOST's settings, so the user's line keeps showing
 * on the host. The laptop's agent-usage.ts does the same for local ptys over
 * its own shared state; this one is stateless (nothing on the host reads the
 * captures yet - the usage popover for a remote tab is Phase 2).
 *
 * Pure node, never Electron: the remote daemon runs it.
 */
function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** The config dirs a pty's Claude may run under on the host (agent-usage.ts › candidateClaudeDirs). */
export function hostClaudeDirs(home: string, env: Record<string, string | undefined>): string[] {
  const dirs = new Set<string>([join(home, '.claude')]);
  const fromEnv = env.CLAUDE_CONFIG_DIR?.trim();
  if (fromEnv) dirs.add(fromEnv);
  try {
    for (const entry of readdirSync(home, { withFileTypes: true })) {
      if (entry.isDirectory() && /^\.claude[-_.]/.test(entry.name))
        dirs.add(join(home, entry.name));
    }
  } catch {
    // An unreadable home only costs the pre-seeded rows.
  }
  return [...dirs];
}

/**
 * Prepare pty `ptyId`'s capture under `dir`; the capture file's path, or null
 * when the folder cannot be made (the launch goes ahead without).
 */
export function prepareHostUsageCapture(
  dir: string,
  ptyId: string,
  cwd: string,
  host: { home: string; env: Record<string, string | undefined> },
): string | null {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }
  const base = usageCaptureFileName(ptyId);
  const file = join(dir, base);
  try {
    // A new launch starts unattributed, whatever an earlier pty of this id said.
    rmSync(file, { force: true });
    for (const name of readdirSync(dir)) {
      if (name.startsWith(`${base}.statusline.`)) rmSync(join(dir, name), { force: true });
    }
    const rows: Array<{ dir: string; commandFile: string }> = [];
    const files = new Map<string, string>();
    for (const raw of hostClaudeDirs(host.home, host.env)) {
      const line = effectiveStatusLine([
        readJson(join(cwd, '.claude', 'settings.local.json')),
        readJson(join(cwd, '.claude', 'settings.json')),
        readJson(join(resolveAgentDir('claude', raw, host.home), 'settings.json')),
      ]);
      if (!line) continue;
      let commandFile = files.get(line.command);
      if (!commandFile) {
        commandFile = join(dir, `${base}.statusline.${files.size}`);
        writeFileSync(commandFile, line.command, { encoding: 'utf8', mode: 0o600 });
        files.set(line.command, commandFile);
      }
      rows.push({ dir: raw, commandFile });
    }
    const table = `${file}.statusline`;
    writeFileSync(`${table}.tmp`, statusLineMap(rows), { encoding: 'utf8', mode: 0o600 });
    renameSync(`${table}.tmp`, table);
  } catch {
    // Without a table the script prints nothing - the agent itself is unaffected.
  }
  return file;
}

/** A pty is gone: its capture and table go too. */
export function forgetHostUsageCapture(dir: string, ptyId: string): void {
  const base = usageCaptureFileName(ptyId);
  try {
    for (const name of readdirSync(dir)) {
      if (name === base || name.startsWith(`${base}.`)) rmSync(join(dir, name), { force: true });
    }
  } catch {
    // No folder, nothing to forget.
  }
}
