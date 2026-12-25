import { keptFiles } from '../../src/main/kept-files';
import { agentFilesRoot } from '../../src/main/private-tmp';
import { AGENT_INSTRUCTIONS_HOST, d0CliScript } from '../main/d0/d0-cli';
import { writeD0Files } from '../main/d0/d0-files';

/**
 * The `d0` command on a remote host
 * (every namespace): the
 * client script and its launcher, and the instructions an agent is told at
 * launch, in the private agent-files folder. The launcher runs the script on
 * the daemon's own `process.execPath` - the runtime's Node, so a host needs
 * nothing installed (the `ELECTRON_RUN_AS_NODE=1` it sets is a no-op under
 * plain Node). The files are laid out by `writeD0Files`:
 * a daemon of an older build still draining its terminals
 * writes its own beside them, never over them. Checked on every
 * use (kept-files.ts): the temp folder is swept under a daemon that runs for
 * days.
 */
export function hostD0Files(deps: { execPath: string; agentRoot?: () => string | null }): {
  binDir: () => string | null;
  instructionsPath: () => string | null;
} {
  let instructions: string | null = null;
  const binDir = keptFiles(() => {
    const root = (deps.agentRoot ?? (() => agentFilesRoot()))();
    if (!root) throw new Error('no private folder for the agent files');
    const files = writeD0Files({
      root,
      execPath: deps.execPath,
      platform: 'linux',
      script: d0CliScript({ host: true }),
      instructions: `${AGENT_INSTRUCTIONS_HOST}\n`,
    });
    instructions = files.instructions;
    return { path: files.binDir, files: files.files };
  });
  return {
    binDir,
    instructionsPath: () => (binDir() ? instructions : null),
  };
}
