import { join } from 'node:path';
import { app, ipcMain, safeStorage } from 'electron';
import type { IpcRegistrar } from '@main/pro-ipc';
import { createEncryptedStore, type EncryptedStore } from '../encrypted-store';
import { canKeepSecrets, secretsUnavailableMessage } from '../secure-storage';
import { isTrustedSender } from '@main/ipc-util';
import {
  normalizeJiraSite,
  parseBoardConfig,
  parseBoardList,
  parseStatusNames,
  parseIssueDetail,
  parseMyself,
  parseProjects,
  parseSearch,
  parseTransitions,
  scopeJql,
  searchFields,
  withDefaultOrder,
  type JiraBoardColumn,
  type JiraIssueDetail,
  type JiraProject,
  type JiraSearchResult,
  type JiraTransition,
  type JiraUser,
} from './jira-parse';

/**
 * Jira Cloud bridge: per-site connections whose API tokens live encrypted on
 * disk (OS keychain via safeStorage), keyed by the connection row's id - the
 * jira_connections TABLE carries site/email only, so the DB and settings
 * export stay secret-free. Connection rows themselves are written by the
 * renderer through the generic db bridge; main only holds tokens and does the
 * HTTP.
 *
 * All parsing lives in jira-parse.ts (pure, tested); this module only wires
 * fetch, the token store and IPC around it.
 */

const UNTRUSTED = { error: 'Untrusted sender' };
const API_TIMEOUT_MS = 20_000;
const TOKENS_FILE = 'jira-tokens.json';
/** Cloud caps search pages at 100; one page is plenty for a board column. */
const MAX_RESULTS = 100;

const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

let tokens: EncryptedStore | null = null;

/** Lazy so plain-node unit tests can mock electron before first use. */
function tokenStore(): EncryptedStore {
  if (!tokens) {
    tokens = createEncryptedStore(join(app.getPath('userData'), TOKENS_FILE), {
      // Never plaintext: with no keyring the store must refuse, not fall back.
      isAvailable: () => canKeepSecrets(safeStorage, process.platform),
      encrypt: (plain) => safeStorage.encryptString(plain),
      decrypt: (blob) => safeStorage.decryptString(blob),
    });
  }
  return tokens;
}

/** Auth fields every ticket call carries (the renderer owns the rows). */
type JiraAuth = { connectionId: string; site: string; email: string };

function readAuth(payload: unknown): (JiraAuth & { token: string }) | { error: string } {
  const p = payload as Partial<JiraAuth> | null;
  if (!isNonEmptyStr(p?.connectionId) || !isNonEmptyStr(p?.site) || !isNonEmptyStr(p?.email)) {
    return { error: 'Missing connection details' };
  }
  const site = normalizeJiraSite(p.site);
  if (!site) return { error: 'Not a valid Jira site' };
  const token = tokenStore().getItem(p.connectionId);
  if (typeof token !== 'string' || token.length === 0) {
    return { error: 'No stored token for this connection - reconnect it in Settings.' };
  }
  return { connectionId: p.connectionId, site, email: p.email, token };
}

async function jiraFetch(
  site: string,
  email: string,
  token: string,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; json: unknown; error?: undefined } | { error: string }> {
  let res: Response;
  try {
    res = await fetch(`https://${site}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`,
        Accept: 'application/json',
        'User-Agent': 'double0-desktop',
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      return { error: `${site} did not respond in time.` };
    }
    return { error: `Could not reach ${site}.` };
  }
  const json = res.status === 204 ? null : await res.json().catch(() => null);
  return { status: res.status, json };
}

function statusError(site: string, status: number): string {
  if (status === 401) return `${site} rejected the credentials - check the email and API token.`;
  if (status === 403) return `${site} refused the request - the token lacks permission.`;
  if (status === 404) return `Not found on ${site}.`;
  if (status === 429) return `${site} is rate-limiting requests - try again in a moment.`;
  return `${site} answered ${String(status)}.`;
}

const CHANNELS = [
  'jira:connect',
  'jira:disconnect',
  'jira:tokenStates',
  'jira:projects',
  'jira:search',
  'jira:issue',
  'jira:transitions',
  'jira:transition',
  'jira:boardColumns',
  'jira:changedCount',
] as const;

export function registerJiraIpc(ipc: IpcRegistrar = ipcMain): () => void {
  // Validate site+email+token against /myself, then store the token under the
  // (renderer-generated) connection id. The renderer inserts the DB row only
  // after this resolves ok, so a failed probe never leaves a dead connection.
  ipc.handle(
    'jira:connect',
    async (
      e,
      payload: { connectionId?: unknown; site?: unknown; email?: unknown; token?: unknown },
    ): Promise<{ site: string; account: JiraUser; error?: undefined } | { error: string }> => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isNonEmptyStr(payload?.connectionId)) return { error: 'Missing connection id' };
      const site = isNonEmptyStr(payload?.site) ? normalizeJiraSite(payload.site) : null;
      if (!site) return { error: 'Enter the site, like acme.atlassian.net.' };
      if (!isNonEmptyStr(payload?.email)) return { error: 'Enter the account email.' };
      if (!isNonEmptyStr(payload?.token)) return { error: 'Enter an API token first.' };
      if (!canKeepSecrets(safeStorage, process.platform)) {
        return { error: secretsUnavailableMessage(process.platform) };
      }
      const res = await jiraFetch(site, payload.email, payload.token, '/rest/api/3/myself');
      if (res.error !== undefined) return { error: res.error };
      if (res.status !== 200) return { error: statusError(site, res.status) };
      const account = parseMyself(res.json);
      if (!account) return { error: `Unexpected ${site} response.` };
      tokenStore().setItem(payload.connectionId, payload.token);
      return { site, account };
    },
  );

  ipc.handle(
    'jira:disconnect',
    (
      e,
      payload: { connectionId?: unknown },
    ): { ok: true; error?: undefined } | { error: string } => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isNonEmptyStr(payload?.connectionId)) return { error: 'Missing connection id' };
      tokenStore().setItem(payload.connectionId, null);
      return { ok: true };
    },
  );

  // Which connections have a readable token on THIS machine - imported rows
  // (settings transfer) and keychain hiccups both surface as false, which the
  // settings card renders as a reconnect state.
  ipc.handle(
    'jira:tokenStates',
    (
      e,
      payload: { connectionIds?: unknown },
    ): { states: Record<string, boolean>; error?: undefined } | { error: string } => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      const ids = Array.isArray(payload?.connectionIds)
        ? payload.connectionIds.filter(isNonEmptyStr)
        : [];
      const states: Record<string, boolean> = {};
      for (const id of ids) states[id] = typeof tokenStore().getItem(id) === 'string';
      return { states };
    },
  );

  ipc.handle(
    'jira:projects',
    async (
      e,
      payload: unknown,
    ): Promise<{ projects: JiraProject[]; error?: undefined } | { error: string }> => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      const auth = readAuth(payload);
      if ('error' in auth) return auth;
      const res = await jiraFetch(
        auth.site,
        auth.email,
        auth.token,
        '/rest/api/3/project/search?maxResults=100',
      );
      if (res.error !== undefined) return { error: res.error };
      if (res.status !== 200) return { error: statusError(auth.site, res.status) };
      return { projects: parseProjects(res.json) };
    },
  );

  // One board column = one search. `projectKey` scopes the JQL (jira-parse
  // scopeJql); `withCount` adds the approximate-count round trip so column
  // headers and the new-column preview can show the true match total.
  ipc.handle(
    'jira:search',
    async (
      e,
      payload: { jql?: unknown; projectKey?: unknown; withCount?: unknown },
    ): Promise<{ result: JiraSearchResult; error?: undefined } | { error: string }> => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      const auth = readAuth(payload);
      if ('error' in auth) return auth;
      const raw = typeof payload?.jql === 'string' ? payload.jql : '';
      const scoped = isNonEmptyStr(payload?.projectKey) ? scopeJql(raw, payload.projectKey) : raw;
      const jql = withDefaultOrder(scoped);
      if (jql.trim().length === 0) return { error: 'Empty query' };
      const res = await jiraFetch(auth.site, auth.email, auth.token, '/rest/api/3/search/jql', {
        method: 'POST',
        body: { jql, maxResults: MAX_RESULTS, fields: searchFields() },
      });
      if (res.error !== undefined) return { error: res.error };
      if (res.status !== 200) return { error: statusError(auth.site, res.status) };
      const result = parseSearch(res.json);
      if (payload?.withCount === true) {
        const count = await jiraFetch(
          auth.site,
          auth.email,
          auth.token,
          '/rest/api/3/search/approximate-count',
          { method: 'POST', body: { jql } },
        );
        if (count.error === undefined && count.status === 200) {
          const total = (count.json as { count?: unknown } | null)?.count;
          if (typeof total === 'number') result.total = total;
        }
      }
      return { result };
    },
  );

  ipc.handle(
    'jira:issue',
    async (
      e,
      payload: { key?: unknown },
    ): Promise<{ issue: JiraIssueDetail; error?: undefined } | { error: string }> => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      const auth = readAuth(payload);
      if ('error' in auth) return auth;
      if (!isNonEmptyStr(payload?.key)) return { error: 'Missing ticket key' };
      const fields = [...searchFields(), 'description', 'comment'].join(',');
      const res = await jiraFetch(
        auth.site,
        auth.email,
        auth.token,
        `/rest/api/3/issue/${encodeURIComponent(payload.key)}?fields=${fields}`,
      );
      if (res.error !== undefined) return { error: res.error };
      if (res.status !== 200) return { error: statusError(auth.site, res.status) };
      const issue = parseIssueDetail(res.json);
      if (!issue) return { error: `Unexpected ${auth.site} response.` };
      return { issue };
    },
  );

  // The live-update delta probe: ONE approximate-count request answering
  // "did anything change?", so fast polling stays cheap - the full feed
  // re-fetch only runs when this says yes.
  ipc.handle(
    'jira:changedCount',
    async (
      e,
      payload: { jql?: unknown },
    ): Promise<{ count: number; error?: undefined } | { error: string }> => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      const auth = readAuth(payload);
      if ('error' in auth) return auth;
      if (!isNonEmptyStr(payload?.jql)) return { error: 'Empty query' };
      const res = await jiraFetch(
        auth.site,
        auth.email,
        auth.token,
        '/rest/api/3/search/approximate-count',
        { method: 'POST', body: { jql: payload.jql } },
      );
      if (res.error !== undefined) return { error: res.error };
      if (res.status !== 200) return { error: statusError(auth.site, res.status) };
      const count = (res.json as { count?: unknown } | null)?.count;
      return { count: typeof count === 'number' ? count : 0 };
    },
  );

  // The project's Jira-software board columns (Agile API): first board of the
  // project, then its column→statuses mapping. A project without a board is
  // not an error - the menu just falls back to raw transitions.
  ipc.handle(
    'jira:boardColumns',
    async (
      e,
      payload: { projectKey?: unknown },
    ): Promise<{ columns: JiraBoardColumn[]; error?: undefined } | { error: string }> => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      const auth = readAuth(payload);
      if ('error' in auth) return auth;
      if (!isNonEmptyStr(payload?.projectKey)) return { error: 'Missing project key' };
      const list = await jiraFetch(
        auth.site,
        auth.email,
        auth.token,
        `/rest/agile/1.0/board?projectKeyOrId=${encodeURIComponent(payload.projectKey)}&maxResults=1`,
      );
      if (list.error !== undefined) return { error: list.error };
      if (list.status !== 200) return { error: statusError(auth.site, list.status) };
      const boardId = parseBoardList(list.json);
      if (boardId == null) return { columns: [] };
      const config = await jiraFetch(
        auth.site,
        auth.email,
        auth.token,
        `/rest/agile/1.0/board/${String(boardId)}/configuration`,
      );
      if (config.error !== undefined) return { error: config.error };
      if (config.status !== 200) return { error: statusError(auth.site, config.status) };
      // Column configs carry status IDS only; names make the generated JQL
      // readable (`status IN ("Blocked")`). Best-effort - ids still work.
      const statuses = await jiraFetch(auth.site, auth.email, auth.token, '/rest/api/3/status');
      const names =
        statuses.error === undefined && statuses.status === 200
          ? parseStatusNames(statuses.json)
          : {};
      return { columns: parseBoardConfig(config.json, names) };
    },
  );

  ipc.handle(
    'jira:transitions',
    async (
      e,
      payload: { key?: unknown },
    ): Promise<{ transitions: JiraTransition[]; error?: undefined } | { error: string }> => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      const auth = readAuth(payload);
      if ('error' in auth) return auth;
      if (!isNonEmptyStr(payload?.key)) return { error: 'Missing ticket key' };
      const res = await jiraFetch(
        auth.site,
        auth.email,
        auth.token,
        `/rest/api/3/issue/${encodeURIComponent(payload.key)}/transitions?expand=transitions.fields`,
      );
      if (res.error !== undefined) return { error: res.error };
      if (res.status !== 200) return { error: statusError(auth.site, res.status) };
      return { transitions: parseTransitions(res.json) };
    },
  );

  ipc.handle(
    'jira:transition',
    async (
      e,
      payload: { key?: unknown; transitionId?: unknown },
    ): Promise<{ ok: true; error?: undefined } | { error: string }> => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      const auth = readAuth(payload);
      if ('error' in auth) return auth;
      if (!isNonEmptyStr(payload?.key)) return { error: 'Missing ticket key' };
      if (!isNonEmptyStr(payload?.transitionId)) return { error: 'Missing transition' };
      const res = await jiraFetch(
        auth.site,
        auth.email,
        auth.token,
        `/rest/api/3/issue/${encodeURIComponent(payload.key)}/transitions`,
        { method: 'POST', body: { transition: { id: payload.transitionId } } },
      );
      if (res.error !== undefined) return { error: res.error };
      if (res.status !== 204 && res.status !== 200) {
        return { error: statusError(auth.site, res.status) };
      }
      return { ok: true };
    },
  );

  return () => {
    for (const channel of CHANNELS) ipc.removeHandler(channel);
  };
}
