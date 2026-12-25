import { NO_PROMPT_ENV, runtimeFor } from '@main/host-runtime';

/**
 * The repository's pull / merge request template, the first one found at
 * `head`: it prefills a new request's
 * description and shapes its draft. Read through git, so a host repository's
 * comes from the host.
 */
const TEMPLATE_PATHS = [
  '.github/pull_request_template.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
  'docs/pull_request_template.md',
  'pull_request_template.md',
  '.gitlab/merge_request_templates/Default.md',
];

export async function readRequestTemplate(root: string, head = 'HEAD'): Promise<string | null> {
  for (const path of TEMPLATE_PATHS) {
    const r = await runtimeFor(root)
      .exec('git', ['show', `${head}:${path}`], {
        cwd: root,
        overlayEnv: NO_PROMPT_ENV,
        timeoutMs: 10_000,
        maxStdout: 16 * 1024,
      })
      .catch(() => null);
    if (r?.code === 0 && r.stdout.trim()) return r.stdout;
  }
  return null;
}
