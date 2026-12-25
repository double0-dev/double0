/**
 * API keys for chat agents that may only run on one:
 * a ChatGPT login is not offered through the Codex
 * App Server, which `codex-acp` is built on, so a Codex CHAT runs on the user's OpenAI API key only. (Codex in
 * a terminal tab is the user's own CLI on their own login, untouched.)
 *
 * The Codex chat gets the key and a Codex home of its own: a ChatGPT login
 * stored in the user's `~/.codex` (`auth.json`) is never within its reach.
 * The user's `config.toml` (models, MCP servers) is copied in at each
 * launch, so their settings still apply.
 *
 * Keys are encrypted with the OS keychain (Electron safeStorage) at rest and
 * never sent to a window - the renderer learns only whether one is set.
 */
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ChatLaunch } from './chat-host';

export type KeyProvider = 'openai';

/** Whether a chat command launches Codex's ACP adapter. */
export function isCodexChatCommand(command: string): boolean {
  return /(^|[\s/@])codex-acp(@|\s|$)/.test(command);
}

/** A plausible OpenAI API key (refuses pasted noise; the API is the real check). */
export function isPlausibleOpenAiKey(key: string): boolean {
  return /^sk-[A-Za-z0-9_-]{20,300}$/.test(key.trim());
}

export type KeyCrypto = {
  available: () => boolean;
  encrypt: (plain: string) => Buffer;
  decrypt: (data: Buffer) => string;
};

/** The stored keys, one encrypted entry per provider in `<userData>/agent-keys.json`. */
export class AgentKeyStore {
  constructor(
    private readonly file: string,
    private readonly crypto: KeyCrypto,
  ) {}

  private async read(): Promise<Partial<Record<KeyProvider, string>>> {
    try {
      return JSON.parse(await readFile(this.file, 'utf8')) as Partial<Record<KeyProvider, string>>;
    } catch {
      return {};
    }
  }

  async has(provider: KeyProvider): Promise<boolean> {
    return !!(await this.read())[provider];
  }

  async get(provider: KeyProvider): Promise<string | null> {
    const raw = (await this.read())[provider];
    if (!raw || !this.crypto.available()) return null;
    try {
      return this.crypto.decrypt(Buffer.from(raw, 'base64'));
    } catch {
      return null;
    }
  }

  /** Store (or with null, forget) a key; false when it can't be stored safely. */
  async set(provider: KeyProvider, key: string | null): Promise<boolean> {
    const all = await this.read();
    if (key === null) delete all[provider];
    else {
      if (!this.crypto.available()) return false;
      all[provider] = this.crypto.encrypt(key.trim()).toString('base64');
    }
    if (Object.keys(all).length === 0) {
      await rm(this.file, { force: true });
      return true;
    }
    await writeFile(this.file, JSON.stringify(all), { encoding: 'utf8', mode: 0o600 });
    return true;
  }
}

export const CODEX_ENV_IN_COMMAND =
  "The Codex chat's command can't set CODEX_HOME or an API key - it runs on its own Codex home and your stored key.";

export const CODEX_KEY_MISSING =
  'The Codex chat runs on your OpenAI API key - add it in the New Session dialog. (Codex in a terminal tab uses your own login.)';

/**
 * The launch of a Codex chat: the stored key in its env and a Codex home of
 * its own (no ChatGPT login there), seeded with the user's config. Any other
 * agent passes through unchanged.
 */
export async function prepareChatLaunch(
  launch: ChatLaunch,
  deps: { keys: Pick<AgentKeyStore, 'get'>; codexHome: string; userCodexHome?: string },
): Promise<ChatLaunch | { error: string }> {
  if (!isCodexChatCommand(launch.command)) return launch;
  // A `VAR=… codex-acp` prefix applies after this env (`sh -c`): it could
  // point the chat at the user's own login (CODEX_HOME) or another key
  // (review, 2026-10-06).
  if (/(^|[\s;&|(])(CODEX_HOME|CODEX_API_KEY|OPENAI_[A-Z_]*)=/.test(launch.command)) {
    return { error: CODEX_ENV_IN_COMMAND };
  }
  const key = await deps.keys.get('openai');
  if (!key) return { error: CODEX_KEY_MISSING };
  await mkdir(deps.codexHome, { recursive: true, mode: 0o700 });
  const userHome = deps.userCodexHome ?? (launch.env.CODEX_HOME || join(homedir(), '.codex'));
  await copyFile(join(userHome, 'config.toml'), join(deps.codexHome, 'config.toml')).catch(
    () => undefined,
  );
  return {
    ...launch,
    env: {
      ...launch.env,
      CODEX_HOME: deps.codexHome,
      OPENAI_API_KEY: key,
      CODEX_API_KEY: key,
    },
  };
}
