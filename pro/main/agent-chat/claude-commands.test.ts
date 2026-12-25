import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BUILTIN_COMMANDS, claudeCommands, frontMatterDescription } from './claude-commands';

describe('frontMatterDescription', () => {
  it("reads the front matter's description, quotes and all", () => {
    expect(frontMatterDescription('---\nname: x\ndescription: "Ship it"\n---\nbody')).toBe(
      'Ship it',
    );
    expect(frontMatterDescription('no front matter')).toBe('');
  });
});

describe('claudeCommands', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'double0-cmds-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const file = (path: string, text: string) => {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  };

  it("lists the project's and the user's commands and skills before the built-ins, each once", async () => {
    file('repo/.claude/commands/deploy.md', '---\ndescription: Deploy acme\n---\n');
    file('repo/.claude/commands/db/migrate.md', 'Run the migrations');
    file('config/commands/deploy.md', '---\ndescription: The user one\n---\n');
    file(
      'config/skills/review-pr/SKILL.md',
      '---\nname: review-pr\ndescription: Review a PR\n---\n',
    );
    const list = await claudeCommands(join(dir, 'repo'), join(dir, 'config'));
    expect(list.slice(0, 3)).toEqual([
      { name: 'db:migrate', description: '' },
      { name: 'deploy', description: 'Deploy acme' },
      { name: 'review-pr', description: 'Review a PR' },
    ]);
    expect(list.filter((c) => c.name === 'deploy')).toHaveLength(1);
    expect(list.slice(3)).toEqual(BUILTIN_COMMANDS);
  });

  it('is just the built-ins where nothing is configured', async () => {
    expect(await claudeCommands(null, join(dir, 'missing'))).toEqual(BUILTIN_COMMANDS);
  });
});
