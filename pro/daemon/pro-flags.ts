/**
 * The daemon flags Pro passes and reads itself: main adds them
 * through `MainExtension.daemonArgs`, the core daemon hands its whole argv on
 * (`LocalServingArgs.argv`, `RemoteServingArgs.argv`) and never reads them.
 */
export type ProDaemonFlags = {
  /** Where chat logs live (`<userData>/agent-chats`); null = this daemon hosts no chats. */
  chatRoot: string | null;
  /**
   * The per-tab Claude records (`<userData>/claude-sessions`) and the status
   * line captures folder: given both, the daemon hosts the chat view over its
   * terminals' Claude.
   */
  claudeRecords: string | null;
  usageCaptures: string | null;
  /** `<userData>/codex-sessions`: the chat view follows a terminal's Codex too. */
  codexRecords: string | null;
};

/** The flags' names on the daemon's command line. */
export const PRO_DAEMON_FLAG = {
  chatRoot: '--chat-root',
  claudeRecords: '--claude-records',
  usageCaptures: '--usage-captures',
  codexRecords: '--codex-records',
} as const;

export function proDaemonFlags(argv: readonly string[]): ProDaemonFlags {
  const get = (flag: string): string | null => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
  };
  return {
    chatRoot: get(PRO_DAEMON_FLAG.chatRoot),
    claudeRecords: get(PRO_DAEMON_FLAG.claudeRecords),
    usageCaptures: get(PRO_DAEMON_FLAG.usageCaptures),
    codexRecords: get(PRO_DAEMON_FLAG.codexRecords),
  };
}

/** The flags for a daemon command line (null values left out). */
export function proDaemonArgv(flags: Partial<ProDaemonFlags>): string[] {
  const out: string[] = [];
  for (const key of Object.keys(PRO_DAEMON_FLAG) as (keyof ProDaemonFlags)[]) {
    const value = flags[key];
    if (value) out.push(PRO_DAEMON_FLAG[key], value);
  }
  return out;
}
