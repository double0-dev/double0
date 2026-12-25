import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeD0Files } from './d0-files';

// Two builds on one machine share the agent-files folder (the installed app
// and `pnpm dev`): each one's terminals must keep running its own `d0`, and
// earlier builds' terminals keep the names they read.
//

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'd0-files-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const build = (execPath: string, script: string, instructions = 'told\n') =>
  writeD0Files({ root, execPath, platform: 'darwin', script, instructions });

describe('writeD0Files', () => {
  it("gives each build a launcher folder of its own, which the other's writes never touch", () => {
    const dev = build('/Apps/dev/Electron', '// dev client');
    const installed = build('/Applications/double0.app/double0', '// installed client');
    expect(dev.binDir).not.toBe(installed.binDir);
    const devLauncher = readFileSync(join(dev.binDir, 'd0'), 'utf8');
    expect(devLauncher).toContain("'/Apps/dev/Electron'");
    expect(devLauncher).toContain(join(root, 'double0-bin', 'd0-cli-'));
    // The installed app wrote after dev: dev's launcher still runs dev's client.
    expect(readFileSync(join(dev.binDir, 'd0'), 'utf8')).toBe(devLauncher);
    expect(readFileSync(join(installed.binDir, 'd0'), 'utf8')).toContain('double0.app');
    expect(statSync(join(dev.binDir, 'd0')).mode & 0o111).not.toBe(0);
    // Every file a build relies on is in its kept list.
    expect(dev.files).toContain(join(dev.binDir, 'd0'));
    expect(dev.files).toContain(dev.instructions);
  });

  it('names the same folder for the same build, so a rewrite lands in place', () => {
    expect(build('/x/node', '// s').binDir).toBe(build('/x/node', '// s').binDir);
  });

  it("keeps writing the names earlier builds' terminals read", () => {
    const files = build('/x/node', '// s', 'the instructions\n');
    expect(readFileSync(join(root, 'double0-bin', 'd0-instructions.md'), 'utf8')).toBe(
      'the instructions\n',
    );
    expect(readFileSync(join(root, 'double0-bin', 'd0'), 'utf8')).toBe(
      readFileSync(join(files.binDir, 'd0'), 'utf8'),
    );
    expect(files.instructions).toMatch(/d0-instructions-[0-9a-f]{12}\.md$/);
  });

  it('writes a .cmd launcher on Windows', () => {
    const files = writeD0Files({
      root,
      execPath: 'C:\\double0\\double0.exe',
      platform: 'win32',
      script: '// s',
      instructions: 'x',
    });
    expect(readFileSync(join(files.binDir, 'd0.cmd'), 'utf8')).toContain('%*');
  });
});
