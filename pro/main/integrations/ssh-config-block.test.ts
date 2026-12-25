import { describe, expect, it } from 'vitest';
import { hostBlock, hasHostBlock, removeHostBlock, upsertHostBlock } from './ssh-config-block';

const GITHUB = {
  label: 'GitHub',
  host: 'github.com',
  identityFile: '~/.ssh/double0_github_ed25519',
};
const GITLAB = {
  label: 'GitLab',
  host: 'gitlab.com',
  identityFile: '~/.ssh/double0_gitlab_ed25519',
};

// The user config this must coexist with: a catch-all IdentityAgent (1Password).
const USER_CONFIG = `

Host *
\tIdentityAgent "~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock"
`;

describe('upsertHostBlock', () => {
  it('prepends the block so it outranks a Host * catch-all', () => {
    const result = upsertHostBlock(USER_CONFIG, GITHUB);
    expect(result.indexOf('Host github.com')).toBeLessThan(result.indexOf('Host *'));
    expect(result).toContain(`IdentityFile ${GITHUB.identityFile}`);
    expect(result).toContain('IdentityAgent none');
    // The user's own config survives verbatim.
    expect(result).toContain('2BUA8C4S2C.com.1password');
  });

  it('is idempotent (re-upsert replaces, never duplicates)', () => {
    const once = upsertHostBlock(USER_CONFIG, GITHUB);
    const twice = upsertHostBlock(once, GITHUB);
    expect(twice).toBe(once);
    expect(twice.match(/Host github\.com/g)).toHaveLength(1);
  });

  it('works on a missing/empty config', () => {
    const result = upsertHostBlock('', GITHUB);
    expect(result).toBe(`${hostBlock(GITHUB)}\n`);
  });

  it('keeps the markers the GitHub-only version wrote (back-compat)', () => {
    // A config wired before GitLab existed must still be recognized + removable.
    expect(hostBlock(GITHUB)).toContain('# >>> double0 GitHub integration >>>');
    expect(hostBlock(GITHUB)).toContain('# <<< double0 GitHub integration <<<');
  });
});

describe('provider blocks coexist', () => {
  it('lets GitHub and GitLab blocks live side by side, above Host *', () => {
    const both = upsertHostBlock(upsertHostBlock(USER_CONFIG, GITHUB), GITLAB);
    expect(hasHostBlock(both, 'GitHub')).toBe(true);
    expect(hasHostBlock(both, 'GitLab')).toBe(true);
    expect(both.indexOf('Host gitlab.com')).toBeLessThan(both.indexOf('Host *'));
    expect(both.indexOf('Host github.com')).toBeLessThan(both.indexOf('Host *'));
  });

  it('removes one block without touching the other', () => {
    const both = upsertHostBlock(upsertHostBlock(USER_CONFIG, GITHUB), GITLAB);
    const githubOnly = removeHostBlock(both, 'GitLab');
    expect(hasHostBlock(githubOnly, 'GitLab')).toBe(false);
    expect(hasHostBlock(githubOnly, 'GitHub')).toBe(true);
    expect(githubOnly).toContain(`IdentityFile ${GITHUB.identityFile}`);
    expect(githubOnly).toContain('Host *');
  });

  it('re-upserting one provider leaves the other in place', () => {
    const both = upsertHostBlock(upsertHostBlock(USER_CONFIG, GITHUB), GITLAB);
    const again = upsertHostBlock(both, GITHUB);
    expect(again.match(/Host github\.com/g)).toHaveLength(1);
    expect(again.match(/Host gitlab\.com/g)).toHaveLength(1);
  });
});

describe('removeHostBlock', () => {
  it('restores the original config', () => {
    const wired = upsertHostBlock(USER_CONFIG, GITHUB);
    const removed = removeHostBlock(wired, 'GitHub');
    expect(removed).not.toContain('double0');
    expect(removed).toContain('Host *');
    expect(removed).toContain('2BUA8C4S2C.com.1password');
    // Removing again is a no-op.
    expect(removeHostBlock(removed, 'GitHub')).toBe(removed);
  });

  it('detects presence per provider', () => {
    expect(hasHostBlock(USER_CONFIG, 'GitHub')).toBe(false);
    const wired = upsertHostBlock(USER_CONFIG, GITHUB);
    expect(hasHostBlock(wired, 'GitHub')).toBe(true);
    expect(hasHostBlock(wired, 'GitLab')).toBe(false);
  });
});
