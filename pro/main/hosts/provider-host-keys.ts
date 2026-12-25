import type { HostRuntime } from '../../../src/main/host-runtime';

/**
 * The published ssh host keys of the git hosting services, pinned here so a
 * host's first clone over ssh never stops at "Host key verification failed"
 * (nothing may prompt there) and never trusts whatever key the network
 * answers with. Read 2026-11-01 from each service's own HTTPS source and
 * matched against a live `ssh-keyscan` - every fingerprint agreed:
 *   GitHub     https://api.github.com/meta (`ssh_keys`, `ssh_key_fingerprints`)
 *   GitLab     https://docs.gitlab.com/user/gitlab_com/ (SSH known_hosts entries)
 *   Bitbucket  https://bitbucket.org/site/ssh
 * A service that rotates a key needs this table updated; a host whose
 * known_hosts already names the service is left alone either way.
 */
export const PROVIDER_HOST_KEYS: Readonly<Record<string, readonly string[]>> = {
  'github.com': [
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl',
    'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=',
    'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCj7ndNxQowgcQnjshcLrqPEiiphnt+VTTvDP6mHBL9j1aNUkY4Ue1gvwnGLVlOhGeYrnZaMgRK6+PKCUXaDbC7qtbW8gIkhL7aGCsOr/C56SJMy/BCZfxd1nWzAOxSDPgVsmerOBYfNqltV9/hWCqBywINIR+5dIg6JTJ72pcEpEjcYgXkE2YEFXV1JHnsKgbLWNlhScqb2UmyRkQyytRLtL+38TGxkxCflmO+5Z8CSSNY7GidjMIZ7Q4zMjA2n1nGrlTDkzwDCsw+wqFPGQA179cnfGWOWRVruj16z6XyvxvjJwbz0wQZ75XK5tKSb7FNyeIEs4TT4jk+S4dhPeAUC5y+bDYirYgM4GC7uEnztnZyaVWQ7B381AK4Qdrwt51ZqExKbQpTUNn+EjqoTwvqNj4kqx5QUCI0ThS/YkOxJCXmPUWZbhjpCg56i+2aB6CmK2JGhn57K5mj0MNdBXA4/WnwH6XoPWJzK5Nyu2zB3nAZp+S5hpQs+p1vN1/wsjk=',
  ],
  'gitlab.com': [
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAfuCHKVTjquxvt6CM6tdG4SLp1Btn/nOeHHE5UOzRdf',
    'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBFSMqzJeV9rUzU4kWitGjeR4PWSa29SPqJ1fVkhtj3Hw9xjLVXVYrU9QlYWrOLXBpQ6KWjbjTDTdDkoohFzgbEY=',
    'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQCsj2bNKTBSpIYDEGk9KxsGh3mySTRgMtXL583qmBpzeQ+jqCMRgBqB98u3z++J1sKlXHWfM9dyhSevkMwSbhoR8XIq/U0tCNyokEi/ueaBMCvbcTHhO7FcwzY92WK4Yt0aGROY5qX2UKSeOvuP4D6TPqKF1onrSzH9bx9XUf2lEdWT/ia1NEKjunUqu1xOB/StKDHMoX4/OKyIzuS0q/T1zOATthvasJFoPrAjkohTyaDUz2LN5JoH839hViyEG82yB+MjcFV5MU3N1l1QL3cVUCh93xSaua1N85qivl+siMkPGbO5xR/En4iEY6K2XPASUEMaieWVNTRCtJ4S8H+9',
  ],
  'bitbucket.org': [
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIazEu89wgQZ4bqs3d63QSMzYVa0MuJ2e2gKTKqu+UUO',
    'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBPIQmuzMBuKdWeF4+a2sjSSpBK0iqitSQ+5BM9KhpexuGt20JpTVM7u5BDZngncgrqDMbWdxMWWOGtZ9UgbqgZE=',
    'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQDQeJzhupRu0u0cdegZIa8e86EG2qOCsIsD1Xw0xSeiPDlCr7kq97NLmMbpKTX6Esc30NuoqEEHCuc7yWtwp8dI76EEEB1VqY9QJq6vk+aySyboD5QF61I/1WeTwu+deCbgKMGbUijeXhtfbxSxm6JwGrXrhBdofTsbKRUsrN1WoNgUa8uqN1Vx6WAJw1JHPhglEGGHea6QICwJOAr/6mrui/oB7pkaWKHj3z7d1IC4KWLtY47elvjbaTlkN04Kc/5LFEirorGYVbt15kAUlqGM65pk6ZBxtaO3+30LVlORZkxOh+LKL/BvbZ/iRNhItLqNyieoQj/uh/7Iv4uyH/cV/0b4WDSd3DptigWq84lJubb9t/DnZlrJazxyDCulTmKdOR7vs9gMTo+uoIrPSb8ScTtvw65+odKAlBj59dhnVp9zd7QUojOpXlL62Aw56U4oO+FALuevvMjiWeavKhJqlR7i5n9srYcrNV7ttmDw7kf/97P5zauIhxcjX+xHv4M=',
  ],
};

/**
 * The ssh server a git URL names on port 22 - `git@github.com:acme/x.git`,
 * `ssh://git@gitlab.com/acme/x` - lowercased; null for https, a local path
 * or any other port (a pinned key is for the service's port 22 only).
 */
export function sshServerOf(url: string): string | null {
  const ssh = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::(\d+))?\//i.exec(url);
  if (ssh) return ssh[2] && ssh[2] !== '22' ? null : ssh[1].toLowerCase();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return null;
  const scp = /^(?:[^@/:]+@)?([^/:]+):(?!\/\/)/.exec(url);
  return scp ? scp[1].toLowerCase() : null;
}

/** Whether double0 holds a pinned key for `server`. */
export function hasPinnedKeys(server: string | null): server is string {
  return !!server && Object.prototype.hasOwnProperty.call(PROVIDER_HOST_KEYS, server);
}

/**
 * Appends `server`'s pinned keys to the host's `~/.ssh/known_hosts` - only
 * when no entry for it exists there (hashed entries included: `ssh-keygen
 * -F`). A host that already knows the service, even by another key, keeps
 * what it has: double0 never replaces a key, so a changed key still fails
 * loudly. `~/.ssh` is created 0700 when missing, the file is left 0600.
 * A host whose own ssh config sends that name elsewhere (`HostName`, a
 * `HostKeyAlias`, another `Port` - a mirror, a proxy) gets nothing: ssh
 * would look the key up under the other name, and an entry for the real
 * service would only break later connections ("REMOTE HOST IDENTIFICATION
 * HAS CHANGED"). `ssh -G` resolves the config without connecting.
 */
export const TRUST_SCRIPT = [
  'h=$1; shift',
  'd="$HOME/.ssh"; f="$d/known_hosts"',
  'command -v ssh-keygen >/dev/null 2>&1 || exit 3',
  'g=$(ssh -G "$h" 2>/dev/null) || exit 6',
  'n=$(printf "%s\n" "$g" | awk \'$1=="hostname"{print $2; exit}\')',
  'a=$(printf "%s\n" "$g" | awk \'$1=="hostkeyalias"{print $2; exit}\')',
  'p=$(printf "%s\n" "$g" | awk \'$1=="port"{print $2; exit}\')',
  'if [ "$n" != "$h" ] || { [ -n "$a" ] && [ "$a" != "$h" ]; } || [ "${p:-22}" != 22 ]; then echo redirected; exit 0; fi',
  '[ -d "$d" ] || mkdir -m 700 "$d" || exit 4',
  'if [ -f "$f" ] && ssh-keygen -F "$h" -f "$f" >/dev/null 2>&1; then echo known; exit 0; fi',
  'umask 077',
  'for k do printf "%s %s\\n" "$h" "$k" >> "$f" || exit 5; done',
  'echo added',
].join('\n');

/** `redirected`: the host's ssh config names another server for it - left alone. */
export type TrustOutcome = 'added' | 'known' | 'redirected' | 'unpinned' | 'failed';

/**
 * Makes `server` known on the host before git talks to it over ssh. Never
 * throws: a failed write only means git reports the host key as before.
 */
export async function trustProviderHostKey(
  runtime: HostRuntime,
  server: string | null,
): Promise<TrustOutcome> {
  if (!hasPinnedKeys(server)) return 'unpinned';
  try {
    const r = await runtime.exec(
      'sh',
      ['-c', TRUST_SCRIPT, 'sh', server, ...PROVIDER_HOST_KEYS[server]],
      {
        cwd: '/',
        timeoutMs: 10_000,
      },
    );
    if (r.code !== 0) return 'failed';
    const said = r.stdout.trim();
    return said === 'known' || said === 'redirected' ? said : 'added';
  } catch {
    return 'failed';
  }
}
