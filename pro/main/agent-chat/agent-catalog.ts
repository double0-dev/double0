/**
 * The chat agents' catalog as the New session dialog shows it
 * - the shapes core's renderer slot types
 * name; the registry that fills them (`agent-chat/registry.ts`) is Pro.
 */

export type CatalogAgent = {
  id: string;
  name: string;
  version: string;
  description: string;
  website: string | null;
  icon: string | null;
  /** The command a chat session runs - null while a binary agent is not installed. */
  command: string | null;
  kind: 'package' | 'binary' | 'unsupported';
  installed: boolean;
  /**
   * Why it cannot run where the session would (a remote host): "needs Node on build-box", the
   * Codex key chat. Shown on a disabled
   * entry; absent = it can.
   */
  unavailable?: string;
};

export type Catalog = {
  agents: CatalogAgent[];
  source: 'network' | 'cache' | 'bundled';
  fetchedAt: string | null;
  /** No agent can run there now (a host that is away, a runtime without chats). */
  unavailable?: string;
};
