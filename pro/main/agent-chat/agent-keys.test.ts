import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AgentKeyStore,
  CODEX_ENV_IN_COMMAND,
  CODEX_KEY_MISSING,
  isCodexChatCommand,
  isPlausibleOpenAiKey,
  prepareChatLaunch,
} from './agent-keys';

// A reversible stand-in for the OS keychain: what is stored is never the key.
const crypto = {
  available: () => true,
  encrypt: (plain: string) => Buffer.from([...plain].reverse().join('')),
  decrypt: (data: Buffer) => [...data.toString()].reverse().join(''),
};
const KEY = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123';

describe('isCodexChatCommand', () => {
  it("tells Codex's ACP adapter from everything else", () => {
    expect(isCodexChatCommand('npx -y @agentclientprotocol/codex-acp@2.1.1')).toBe(true);
    expect(isCodexChatCommand('npx -y @zed-industries/codex-acp')).toBe(true);
    expect(isCodexChatCommand('opencode acp')).toBe(false);
    expect(isCodexChatCommand('codex')).toBe(false);
  });

  it('accepts only key-shaped input', () => {
    expect(isPlausibleOpenAiKey(KEY)).toBe(true);
    expect(isPlausibleOpenAiKey('hello')).toBe(false);
    expect(isPlausibleOpenAiKey('sk-x; rm -rf ~')).toBe(false);
  });
});

describe('AgentKeyStore and prepareChatLaunch', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'double0-keys-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('stores a key encrypted, reads it back, forgets it', async () => {
    const store = new AgentKeyStore(join(dir, 'agent-keys.json'), crypto);
    expect(await store.has('openai')).toBe(false);
    expect(await store.set('openai', KEY)).toBe(true);
    expect(readFileSync(join(dir, 'agent-keys.json'), 'utf8')).not.toContain(KEY);
    expect(await store.get('openai')).toBe(KEY);
    await store.set('openai', null);
    expect(existsSync(join(dir, 'agent-keys.json'))).toBe(false);
  });

  it('refuses to store a key without secure storage', async () => {
    const store = new AgentKeyStore(join(dir, 'k.json'), { ...crypto, available: () => false });
    expect(await store.set('openai', KEY)).toBe(false);
    expect(existsSync(join(dir, 'k.json'))).toBe(false);
  });

  it('runs a Codex chat on the key, in a Codex home of its own with the user config', async () => {
    const store = new AgentKeyStore(join(dir, 'agent-keys.json'), crypto);
    const userHome = join(dir, 'user-codex');
    mkdirSync(userHome);
    writeFileSync(join(userHome, 'config.toml'), 'model = "gpt-5"');
    writeFileSync(join(userHome, 'auth.json'), '{"chatgpt":"login"}');
    const launch = {
      command: 'npx -y @agentclientprotocol/codex-acp@2.1.1',
      cwd: '/r',
      env: { PATH: '/bin' },
    };
    const deps = { keys: store, codexHome: join(dir, 'chat-home'), userCodexHome: userHome };

    expect(await prepareChatLaunch(launch, deps)).toEqual({ error: CODEX_KEY_MISSING });
    await store.set('openai', KEY);
    const ready = await prepareChatLaunch(launch, deps);
    expect(ready).toMatchObject({
      env: {
        PATH: '/bin',
        CODEX_HOME: join(dir, 'chat-home'),
        OPENAI_API_KEY: KEY,
        CODEX_API_KEY: KEY,
      },
    });
    // The user's settings come along; their ChatGPT login never does.
    expect(readFileSync(join(dir, 'chat-home', 'config.toml'), 'utf8')).toBe('model = "gpt-5"');
    expect(existsSync(join(dir, 'chat-home', 'auth.json'))).toBe(false);
  });

  it("refuses a Codex command that would set its own home or key (the user's login)", async () => {
    const store = new AgentKeyStore(join(dir, 'agent-keys.json'), crypto);
    await store.set('openai', KEY);
    const deps = { keys: store, codexHome: join(dir, 'chat-home') };
    for (const command of [
      'CODEX_HOME=~/.codex npx -y @agentclientprotocol/codex-acp',
      'env OPENAI_API_KEY=sk-other codex-acp',
      'true; CODEX_API_KEY=x codex-acp',
    ]) {
      expect(await prepareChatLaunch({ command, cwd: '/r', env: {} }, deps)).toEqual({
        error: CODEX_ENV_IN_COMMAND,
      });
    }
  });

  it('leaves every other agent alone', async () => {
    const store = new AgentKeyStore(join(dir, 'agent-keys.json'), crypto);
    const launch = { command: 'opencode acp', cwd: '/r', env: {} };
    expect(await prepareChatLaunch(launch, { keys: store, codexHome: join(dir, 'h') })).toBe(
      launch,
    );
  });
});
