/**
 * Creating a pull request (GitHub) or merge request (GitLab) from the app.
 * Pure: the payload checks, the REST
 * request each provider takes and the answer read back. The IPC module sends
 * it with the connected account's token; nothing here sees a token.
 */

export const TITLE_MAX = 255;
export const DESCRIPTION_MAX = 64 * 1024;

export type CreateRequestInput = {
  head: string;
  base: string;
  title: string;
  description: string;
  draft: boolean;
};

/**
 * A branch name the provider can take and git would accept as a branch: no
 * leading `-` (never a flag), none of check-ref-format's forbidden pieces.
 */
export function isBranchName(name: unknown): name is string {
  if (typeof name !== 'string' || name.length === 0 || name.length > 255) return false;
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.')) {
    return false;
  }
  if (name.endsWith('.lock') || name === '@') return false;
  // Control characters, space and git's specials: ~ ^ : ? * [ \ and `@{`, `..`, `//`.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  return !/\.\.|@\{|\/\/|\/\./.test(name);
}

/** The renderer's payload checked field by field; a reason names the field. */
export function parseCreateInput(p: unknown): CreateRequestInput | { error: string } {
  const r = (typeof p === 'object' && p !== null ? p : {}) as Record<string, unknown>;
  if (!isBranchName(r.head)) return { error: 'Invalid source branch.' };
  if (!isBranchName(r.base)) return { error: 'Invalid target branch.' };
  if (r.head === r.base) return { error: 'The source and target branch are the same.' };
  if (typeof r.title !== 'string') return { error: 'Invalid title.' };
  const title = r.title.trim();
  if (!title) return { error: 'The title is empty.' };
  if (title.length > TITLE_MAX || /[\r\n]/.test(title)) {
    return { error: `The title must be one line of at most ${TITLE_MAX} characters.` };
  }
  const description = r.description === undefined ? '' : r.description;
  if (typeof description !== 'string' || description.length > DESCRIPTION_MAX) {
    return { error: 'The description is too long.' };
  }
  if (r.draft !== undefined && typeof r.draft !== 'boolean') return { error: 'Invalid request.' };
  return { head: r.head, base: r.base, title, description, draft: r.draft === true };
}

export type RestRequest = { url: string; body: Record<string, unknown> };

/** `POST /repos/{owner}/{repo}/pulls`. */
export function githubCreateRequest(
  apiBase: string,
  projectRef: string,
  input: CreateRequestInput,
): RestRequest | null {
  const parts = projectRef.split('/');
  if (parts.length !== 2 || parts.some((p) => !p)) return null;
  const [owner, repo] = parts.map(encodeURIComponent);
  return {
    url: `${apiBase}/repos/${owner}/${repo}/pulls`,
    body: {
      title: input.title,
      head: input.head,
      base: input.base,
      body: input.description,
      draft: input.draft,
    },
  };
}

/**
 * `POST /projects/:path/merge_requests`. A draft is the `Draft: ` title
 * prefix, which every GitLab version reads as a draft.
 */
export function gitlabCreateRequest(
  webBase: string,
  projectRef: string,
  input: CreateRequestInput,
): RestRequest {
  const title =
    input.draft && !/^(draft|wip)\s*:/i.test(input.title) ? `Draft: ${input.title}` : input.title;
  return {
    url: `${webBase}/api/v4/projects/${encodeURIComponent(projectRef)}/merge_requests`,
    body: {
      source_branch: input.head,
      target_branch: input.base,
      title,
      description: input.description,
    },
  };
}

export type CreatedRequest = { number: number; url: string };

/** The new request's number and web page out of the provider's answer. */
export function readCreated(provider: 'github' | 'gitlab', json: unknown): CreatedRequest | null {
  const r = json as Record<string, unknown> | null;
  const number = provider === 'github' ? r?.number : r?.iid;
  const url = r?.html_url ?? r?.web_url;
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) return null;
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) return null;
  return { number, url };
}

/**
 * A refusal in the user's words. GitHub answers 422 with `errors[].message`
 * ("A pull request already exists for acme:fix-auth"); GitLab 409 with
 * `message: ["Another open merge request already exists for this source
 * branch: !12"]`, or 400 / 422 with a `message` object per field.
 */
export function readCreateError(
  provider: 'github' | 'gitlab',
  status: number,
  json: unknown,
): string {
  const r = json as Record<string, unknown> | null;
  const parts: string[] = [];
  const collect = (v: unknown): void => {
    if (typeof v === 'string') parts.push(v);
    else if (Array.isArray(v)) v.forEach(collect);
    else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (typeof o.message === 'string') parts.push(o.message);
      else
        for (const [k, val] of Object.entries(o)) {
          if (Array.isArray(val) && val.every((x) => typeof x === 'string')) {
            parts.push(`${k} ${val.join(', ')}`);
          } else collect(val);
        }
    }
  };
  if (provider === 'github') collect(r?.errors);
  if (!parts.length) collect(r?.message);
  if (!parts.length && typeof r?.error === 'string') parts.push(r.error);
  const said = [...new Set(parts.map((s) => s.trim()).filter(Boolean))].join('; ').slice(0, 300);
  if (status === 404) {
    return said && !/^not found$/i.test(said)
      ? said
      : 'The repository was not found - check that the connected account can open it.';
  }
  return said || `The provider refused the request (HTTP ${status}).`;
}
