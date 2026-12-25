// Pure editing of double0-managed blocks in ~/.ssh/config (tested in
// ssh-config-block.test.ts; the file I/O around it lives in integrations.ts).
// One marker-fenced block per hosting provider; blocks coexist independently.
//
// Blocks must be PREPENDED, not appended: ssh_config resolves each option by
// FIRST match in file order, so a user's existing `Host *` (e.g. pointing
// IdentityAgent at 1Password) would win over anything we add below it.

export type HostBlockSpec = {
  /** Marker label - 'GitHub' | 'GitLab'. Keep stable: it identifies the block. */
  label: string;
  /** The ssh host the block scopes to, e.g. 'github.com'. */
  host: string;
  /** ~-relative identity file path (no quoting needed). */
  identityFile: string;
};

const begin = (label: string): string => `# >>> double0 ${label} integration >>>`;
const end = (label: string): string => `# <<< double0 ${label} integration <<<`;

export function hostBlock({ label, host, identityFile }: HostBlockSpec): string {
  return [
    begin(label),
    '# Managed by double0 (Settings → Changes). Safe to delete.',
    `Host ${host}`,
    `  IdentityFile ${identityFile}`,
    '  IdentitiesOnly yes',
    '  IdentityAgent none',
    end(label),
  ].join('\n');
}

export function hasHostBlock(config: string, label: string): boolean {
  return config.includes(begin(label));
}

/** Remove one provider's block (and the blank line it brought), leaving the rest intact. */
export function removeHostBlock(config: string, label: string): string {
  const BEGIN = begin(label);
  const END = end(label);
  const at = config.indexOf(BEGIN);
  if (at === -1) return config;
  const stop = config.indexOf(END, at);
  // A torn block (END lost to manual edits): drop just the BEGIN line.
  const sliceEnd = stop === -1 ? config.indexOf('\n', at) + 1 : stop + END.length;
  let result = config.slice(0, at) + config.slice(sliceEnd < at ? config.length : sliceEnd);
  // Collapse the seam the removal leaves behind.
  result = result.replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n');
  return result;
}

/** Insert (or refresh) one provider's block at the very top of the config. */
export function upsertHostBlock(config: string, spec: HostBlockSpec): string {
  const rest = removeHostBlock(config, spec.label).trimStart();
  const block = hostBlock(spec);
  return rest ? `${block}\n\n${rest}` : `${block}\n`;
}
