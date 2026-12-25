import { claudeSessionRecordsDir, codexSessionRecordsDir } from '../../../src/main/agent-resume';
import { usageCapturesDir } from '../usage/agent-usage';
import { proDaemonArgv } from '../../daemon/pro-flags';
import { chatRootOf } from './chat-daemons';

/**
 * The flags a local session daemon of this build gets (`MainExtension.daemonArgs`):
 * chat agents live in the daemon too,
 * and so does the chat view over a terminal's Claude and Codex,
 * beside its terminals.
 */
export function chatDaemonArgs(userData: string): string[] {
  return proDaemonArgv({
    chatRoot: chatRootOf(userData),
    claudeRecords: claudeSessionRecordsDir(userData),
    usageCaptures: usageCapturesDir(),
    codexRecords: codexSessionRecordsDir(userData),
  });
}
