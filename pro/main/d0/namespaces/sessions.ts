/**
 * `d0 session`: an agent starts
 * another agent session on a branch of its own (`new`), hands one a prompt
 * (`send`) and waits for one to settle (`wait`). `new` and `send` are tier 4:
 * the project's Start sessions switch is off by default, and when it is on
 * EVERY request asks the user in the window first - the prompt shown as
 * written, a stray Enter declining - with no "for this session" memory, here
 * or for a relayed request. What one agent writes becomes another agent's
 * input, so the text is refused when it carries anything hidden
 * (d0-text.ts), and a session started this way may not start or prompt
 * sessions itself (no nesting, `session_spawns`). `wait` is a read: the
 * row's status, polled by the client in rounds of at most WAIT_ROUND_MS.
 *
 * Main checks, asks and records; the window launches (`launchSession`, the
 * single chokepoint) and types (`sendTextToAgent`) - without navigating to
 * the session, moving the keyboard or raising a window.
 */
import type { AgentRequest } from '../../browser/agent-request';
import type { D0Db } from '../actions/commands';
import {
  forgetSpawn,
  isChildOf,
  isSpawned,
  liveChildren,
  recordSpawn,
  sessionState,
  spawnedSince,
  waitWord,
} from '../actions/sessions';
import { listProjectSessions, type SessionListRow } from '../actions/workspace';
import type { D0ActivityInput } from '../d0-activity';
import type { D0Caller } from '../d0-caller';
import { D0_CAPS } from '../d0-limits';
import { D0_WAIT } from '../d0-registry';
import { createKeyedQueue } from '../d0-locks';
import type { HandlerContext } from '../d0-server';
import { hasHidden, normalizeMultiline } from '../d0-text';
import type { D0Response } from './commands';
import type { WindowResult } from './workspace';

/** The user's answer to "let it start / prompt a session?". */
export type SessionAsk = 'yes' | 'no';

/**
 * What came of a question besides an answer: no window shows the session
 * (null), or one showed it and the user let it run out ('unanswered') - then
 * no other window is asked.
 */
export type NoAnswer = null | 'unanswered';

/**
 * What the window shows the user for `new` and launches with: the agent the
 * caller's session runs (its start command), else the Tasks agent setting -
 * read in the window, returned with the yes so the launch is what was shown.
 */
export type SessionTemplate = { command: string; agentLabel: string };

export type NewAnswer = { answer: 'yes'; template: SessionTemplate } | { answer: 'no' };

/** What the window answers to a launch: the branch the worktree got, or why not (3 = no window answered). */
export type LaunchResult = { ok: true; branch?: string } | { error: string; code?: 1 | 2 | 3 };

/**
 * A session `d0` started or prompted: when, and whether main has seen it
 * working since - `wait` reads a settled status as news only then (or after
 * KICK_GRACE_MS): right after `send` the row still reads the idle it was.
 */
export type Kick = { at: number; busy: boolean };

export type SessionsTools<W> = {
  db: D0Db;
  log: (entry: D0ActivityInput) => void;
  /** Ask the user, in a window that shows the caller's session, to start a session. */
  confirmNew: (
    caller: D0Caller<W>,
    ask: { branch: string; prompt: string },
    timeoutMs: number,
  ) => Promise<NewAnswer | NoAnswer>;
  /**
   * Have the ONE window that answered the question launch it (under the id
   * main chose), never opening it; never a second window - a launch that
   * timed out there may still land.
   */
  launch: (
    caller: D0Caller<W>,
    plan: { sessionId: string; branch: string; prompt: string; template: SessionTemplate },
    timeoutMs: number,
  ) => Promise<LaunchResult>;
  /** Ask the user, in a window that shows the caller's session, to send `text` to the target. */
  confirmSend: (
    caller: D0Caller<W>,
    ask: {
      targetId: string;
      targetLabel: string;
      /** The target's host when it is not the caller's (null = this computer). */
      targetHostId: string | null;
      text: string;
      child: boolean;
    },
    timeoutMs: number,
  ) => Promise<SessionAsk | NoAnswer>;
  /** Have ONE window type `text` into the target's agent (the ship flow's path). */
  send: (
    caller: D0Caller<W>,
    target: { sessionId: string; text: string },
    timeoutMs: number,
  ) => Promise<WindowResult>;
  /** Caller sessions with a tier 4 request under way (one at a time each). */
  asking: Set<string>;
  /** Caller sessions whose user said No (or let the question run out), until when (ms). */
  refused: Map<string, number>;
  /** The sessions `d0` started or prompted (noteKickedStatus marks them busy). */
  kicks: Map<string, Kick>;
  newSessionId: () => string;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

/** How long a No to a tier 4 question holds without asking again. */
export const SESSION_REFUSAL_MS = 60_000;
/** The longest one `wait` request waits (the client asks again): inside the 45 s deadline. */
export const WAIT_ROUND_MS = D0_WAIT.roundS * 1000;
/** The longest `--timeout` (the client's loop, in seconds). */
export const WAIT_MAX_S = D0_WAIT.maxS;
/** How often a `wait` re-reads the row. */
export const WAIT_POLL_MS = 500;
/**
 * After `d0` started or prompted a session, a settled status counts only once
 * it was seen working since - or this long after, when the agent never took
 * the prompt up.
 */
export const KICK_GRACE_MS = 20_000;
/** How long the user has for a tier 4 question, at most. */
export const QUESTION_MS = 90_000;
/** How long a window has to launch (`git worktree add`, the seed copy). */
export const LAUNCH_MS = 30_000;
/** How long a window has to type a prompt in. */
export const SEND_MS = 15_000;
/** Kept back from the deadline so the answer reaches the client. */
const MARGIN_MS = 2000;
/** A question with less time than this is not asked. */
const MIN_QUESTION_MS = 5000;
/** How long a kick is remembered (a `wait` after it reads the row alone). */
const KICK_KEEP_MS = 60 * 60_000;

/**
 * Main's feed of session rows (`onSessionRowChanged`): a session `d0` kicked
 * that is seen working counts as having taken the prompt up. Pure.
 */
export function noteKickedStatus(kicks: Map<string, Kick>, row: unknown): void {
  const r = row as { id?: unknown; status?: unknown } | null;
  if (typeof r?.id !== 'string' || typeof r.status !== 'string') return;
  const kick = kicks.get(r.id);
  if (kick && !waitWord(r.status).settled) kick.busy = true;
}

/** Forget what no longer matters: expired No's, old kicks. */
function sweep<W>(tools: SessionsTools<W>): void {
  const now = tools.now();
  for (const [id, until] of tools.refused) if (until <= now) tools.refused.delete(id);
  for (const [id, kick] of tools.kicks) if (now - kick.at > KICK_KEEP_MS) tools.kicks.delete(id);
}

const ok = (out: string): D0Response => ({ code: 0, out });
const fail = (err: string, code: 1 | 2 | 3 = 1): D0Response => ({ code, err });

const NO_WINDOW =
  'no double0 window shows this session - open it there, then run the command again';
const NESTED =
  'a session started with d0 session new may not start or prompt other sessions - ask the user';

/** One `new` at a time per project (the caps read before the launch) and one question per target. */
const projectStarts = createKeyedQueue();
const targetSends = createKeyedQueue();

const baseEntry = <W>(caller: D0Caller<W>, verb: string) => ({
  sessionId: caller.sessionId,
  projectId: caller.projectId,
  ptyId: caller.ptyId,
  ...(caller.relay ? { hostLabel: caller.relay.hostLabel } : {}),
  ns: 'session',
  verb,
});

/** An agent's text kept to one short line for the log and the toast. */
const short = (text: string): string => {
  const line = text.replace(/\s+/g, ' ').trim();
  return `"${line.length > 80 ? `${line.slice(0, 79)}…` : line}"`;
};

/** The text a verb takes: its words, or after `--` / from `--stdin` - one of them. */
function textOf(words: string[], req: AgentRequest): { text: string } | { err: string } {
  const rest = req.rest ?? [];
  if (words.length > 0 && rest.length > 0)
    return { err: 'give the text once: as words, after --, or with --stdin' };
  return { text: (rest.length > 0 ? rest : words).join(' ') };
}

/** Agent text that becomes another agent's prompt: lines and tabs pass, nothing hidden. */
function vetText(raw: string, what: string): { text: string } | { err: string } {
  const n = normalizeMultiline(raw);
  if ('hidden' in n)
    return {
      err: `the ${what} carries a control or invisible character - it must read as it is written`,
    };
  const text = n.text.trim();
  if (!text) return { err: `the ${what} is empty` };
  if (text.length > D0_CAPS.sessionTextChars)
    return { err: `the ${what} is longer than ${D0_CAPS.sessionTextChars} characters` };
  // It is typed or passed as the other agent's input: a leading `-` reads as
  // an option of its CLI (a permission-skipping flag), a leading `/` as a
  // slash command, `!` as its shell mode, `#` as a memory note.
  if (/^[-/!#]/.test(text))
    return {
      err: `the ${what} may not start with - / ! or # (the other agent would read it as an option or a command)`,
    };
  // The user reads it in a dialog before it runs: text pushed below the fold
  // by blank lines is text nobody read.
  if (/\n(?:[ \t]*\n){3,}/.test(text))
    return { err: `the ${what} has three or more blank lines in a row - remove them` };
  return { text };
}

/** The session a `send` / `wait` names: its id, or a prefix of 8+ characters unique in the family. */
function targetOf(rows: SessionListRow[], arg: string | undefined): SessionListRow | null {
  const want = (arg ?? '').trim().toLowerCase();
  if (!want) return null;
  const exact = rows.find((r) => r.id === want);
  if (exact) return exact;
  if (want.length < 8) return null;
  const hits = rows.filter((r) => r.id.startsWith(want));
  return hits.length === 1 ? hits[0] : null;
}

/** The sessions a caller may name: its project family's, a host's own only. */
const familyOf = <W>(caller: D0Caller<W>, db: D0Db): Promise<SessionListRow[]> =>
  listProjectSessions(db, caller.projectId, caller.relay ? { hostId: caller.relay.hostId } : {});

/**
 * One tier 4 request per caller session at a time, and the checks it passes
 * INSIDE that slot before anything is asked: not a session `d0` started (no
 * nesting), no No in the last minute. A second request while one is under
 * way is refused at once, never queued: queued, it would only ask the user
 * again right after they answered - or time out behind the first's question.
 */
async function tier4<W>(
  caller: D0Caller<W>,
  tools: SessionsTools<W>,
  work: () => Promise<D0Response>,
): Promise<D0Response> {
  // Claimed with no await before it: two requests at once cannot both pass.
  if (tools.asking.has(caller.sessionId))
    return fail('another request from this session is waiting on the user - wait for it', 2);
  tools.asking.add(caller.sessionId);
  try {
    sweep(tools);
    if (await isSpawned(tools.db, caller.sessionId)) return fail(NESTED, 2);
    const until = tools.refused.get(caller.sessionId) ?? 0;
    if (tools.now() < until)
      return fail(
        `the user said no a moment ago - try again in ${Math.ceil((until - tools.now()) / 1000)} s, or ask them`,
        2,
      );
    return await work();
  } finally {
    tools.asking.delete(caller.sessionId);
  }
}

/** The time a question may take: QUESTION_MS, less what must follow it before the deadline. */
function questionTime(ctx: HandlerContext, after: number): number {
  const left = ctx.left ? ctx.left() : Number.POSITIVE_INFINITY;
  return Math.min(QUESTION_MS, left - after - MARGIN_MS);
}

/** What the question came to: the answer, or the response that ends the request. */
function answered<W, T>(
  caller: D0Caller<W>,
  tools: SessionsTools<W>,
  answer: T | NoAnswer,
  isNo: (a: T) => boolean,
): { answer: T } | { res: D0Response } {
  if (answer === null) return { res: fail(NO_WINDOW, 3) };
  const hold = (): void => {
    tools.refused.set(caller.sessionId, tools.now() + SESSION_REFUSAL_MS);
  };
  if (answer === 'unanswered') {
    // Left on screen until it ran out: as good as a No for asking again.
    hold();
    return { res: fail('the user did not answer', 2) };
  }
  if (isNo(answer)) {
    hold();
    return { res: fail('the user did not allow it', 2) };
  }
  tools.refused.delete(caller.sessionId);
  return { answer };
}

const isTemplate = (t: unknown): t is SessionTemplate => {
  const r = t as Partial<SessionTemplate> | null;
  return (
    !!r &&
    typeof r.command === 'string' &&
    typeof r.agentLabel === 'string' &&
    r.command.trim().length > 0 &&
    r.command.length <= 500 &&
    r.agentLabel.length <= 32 &&
    !hasHidden(r.command, { tab: true }) &&
    !hasHidden(r.agentLabel)
  );
};

async function sessionNew<W>(
  caller: D0Caller<W>,
  req: AgentRequest,
  tools: SessionsTools<W>,
  ctx: HandlerContext,
): Promise<D0Response> {
  if (req.args.length > 0)
    return fail('d0 session new --branch <name> --prompt "<what to do>" (quote each)');
  const branch = typeof req.flags.branch === 'string' ? req.flags.branch.trim() : '';
  if (!branch) return fail('name its branch: d0 session new --branch <name> --prompt "<text>"');
  if (hasHidden(branch)) return fail('the branch must be one line of plain text');
  if (branch.length > D0_CAPS.branchChars)
    return fail(`the branch is longer than ${D0_CAPS.branchChars} characters`);
  if (!/[a-z0-9]/i.test(branch)) return fail('the branch needs a letter or a digit');
  const given =
    typeof req.flags.prompt === 'string' ? textOf([req.flags.prompt], req) : textOf([], req);
  if ('err' in given) return fail(given.err);
  const vetted = vetText(given.text, 'prompt');
  if ('err' in vetted)
    return fail(
      vetted.err === 'the prompt is empty'
        ? 'give it a prompt: --prompt "<text>", after --, or with --stdin'
        : vetted.err,
    );
  const prompt = vetted.text;

  return tier4(caller, tools, () =>
    projectStarts.run(caller.projectId, async () => {
      // The caps, read inside the project's queue: two `new` at once must not
      // both pass at 4 of 5.
      if ((await liveChildren(tools.db, caller.sessionId)) >= D0_CAPS.liveChildrenPerParent)
        return fail(
          `this session has ${D0_CAPS.liveChildrenPerParent} sessions it started still open - the user archives one first`,
          2,
        );
      const hourAgo = new Date(tools.now() - 60 * 60_000);
      if (
        (await spawnedSince(tools.db, caller.projectId, hourAgo)) >= D0_CAPS.sessionsPerProjectHour
      )
        return fail(
          `agents started ${D0_CAPS.sessionsPerProjectHour} sessions in this project in the last hour - try again later`,
          2,
        );
      // The question and the launch both fit before the deadline: a session
      // never starts after the client was told "timed out".
      const askFor = questionTime(ctx, LAUNCH_MS);
      if (ctx.expired() || askFor < MIN_QUESTION_MS) return fail('timed out');
      const reply = answered(
        caller,
        tools,
        await tools.confirmNew(caller, { branch, prompt }, askFor),
        (a) => a.answer === 'no',
      );
      if ('res' in reply) return reply.res;
      if (reply.answer.answer !== 'yes' || !isTemplate(reply.answer.template))
        return fail('the window answered something else', 1);
      const template = reply.answer.template;
      const launchFor = Math.min(LAUNCH_MS, (ctx.left?.() ?? LAUNCH_MS + MARGIN_MS) - MARGIN_MS);
      // The client was told "timed out", or is about to be: nothing starts.
      if (ctx.expired() || launchFor < MIN_QUESTION_MS) return fail('timed out');
      const sessionId = tools.newSessionId();
      // A child from its first instant - its agent starts at once and could
      // ask `d0 session new` itself - and across a restart: recorded before
      // the launch.
      await recordSpawn(tools.db, {
        childId: sessionId,
        parentId: caller.sessionId,
        projectId: caller.projectId,
        now: new Date(tools.now()),
      });
      tools.kicks.set(sessionId, { at: tools.now(), busy: false });
      const launched = await tools.launch(
        caller,
        { sessionId, branch, prompt, template },
        launchFor,
      );
      if ('error' in launched) {
        // Code 3: the window did not say - the launch may still land, and its
        // session must stay a child. Anything else did not start it - unless
        // its row is there all the same.
        if (launched.code !== 3 && !(await sessionState(tools.db, sessionId)))
          await forgetSpawn(tools.db, sessionId);
        return fail(launched.error, launched.code ?? 1);
      }
      // The branch it got (`-2` when the name was taken), as the window read it.
      const onBranch =
        typeof launched.branch === 'string' &&
        launched.branch.length > 0 &&
        launched.branch.length <= 256 &&
        !hasHidden(launched.branch)
          ? launched.branch
          : branch;
      const id8 = sessionId.slice(0, 8);
      tools.log({
        ...baseEntry(caller, 'new'),
        text: `started a session on branch ${onBranch}: ${short(prompt)}`,
      });
      return ok(
        `started session ${id8} on branch ${onBranch}\nwait for it with: d0 session wait ${id8}`,
      );
    }),
  );
}

async function sessionSend<W>(
  caller: D0Caller<W>,
  req: AgentRequest,
  tools: SessionsTools<W>,
  ctx: HandlerContext,
): Promise<D0Response> {
  if (req.args.length === 0) return fail('name the session: d0 session send <id> "<text>"');
  const given = textOf(req.args.slice(1), req);
  if ('err' in given) return fail(given.err);
  const vetted = vetText(given.text, 'text');
  if ('err' in vetted) return fail(vetted.err);
  const text = vetted.text;
  const family = await familyOf(caller, tools.db);
  const target = targetOf(family, req.args[0]);
  if (!target) return fail(`no session ${req.args[0]} in this project - see d0 sessions`, 2);
  if (target.id === caller.sessionId) return fail('a session cannot prompt itself', 2);
  const id8 = target.id.slice(0, 8);
  const busy = (status: string): D0Response | null =>
    status === 'active'
      ? fail(`session ${id8} is working - wait for it: d0 session wait ${id8}`, 2)
      : status === 'needs-input'
        ? fail(`session ${id8} is waiting for the user's answer`, 2)
        : status === 'archived'
          ? fail(`session ${id8} is archived`, 2)
          : null;
  const before = busy(target.status);
  if (before) return before;
  return tier4(caller, tools, () =>
    targetSends.run(target.id, async () => {
      const child = await isChildOf(tools.db, target.id, caller.sessionId);
      const askFor = questionTime(ctx, SEND_MS);
      if (ctx.expired() || askFor < MIN_QUESTION_MS) return fail('timed out');
      const reply = answered(
        caller,
        tools,
        await tools.confirmSend(
          caller,
          {
            targetId: target.id,
            targetLabel: target.label,
            targetHostId: target.hostId !== caller.hostId ? target.hostId : null,
            text,
            child,
          },
          askFor,
        ),
        (a) => a === 'no',
      );
      if ('res' in reply) return reply.res;
      const sendFor = Math.min(SEND_MS, (ctx.left?.() ?? SEND_MS + MARGIN_MS) - MARGIN_MS);
      if (ctx.expired() || sendFor < 1000) return fail('timed out');
      // The answer took a while: the target may have started meanwhile.
      const now = await sessionState(tools.db, target.id);
      if (!now) return fail('that session is gone', 1);
      const after = busy(now.status);
      if (after) return after;
      const kickedBefore = tools.kicks.get(target.id);
      // Seeded with the status just read (idle or finished): it counts as
      // taken up once it is seen working.
      tools.kicks.set(target.id, { at: tools.now(), busy: false });
      const sent = await tools.send(caller, { sessionId: target.id, text }, sendFor);
      if ('error' in sent) {
        if (kickedBefore === undefined) tools.kicks.delete(target.id);
        else tools.kicks.set(target.id, kickedBefore);
        return fail(sent.error, sent.code ?? 1);
      }
      tools.log({
        ...baseEntry(caller, 'send'),
        text: `sent session ${id8} (${target.label.slice(0, 64)}): ${short(text)}`,
      });
      return ok(`sent to session ${id8}\nwait for it with: d0 session wait ${id8}`);
    }),
  );
}

async function sessionWait<W>(
  caller: D0Caller<W>,
  req: AgentRequest,
  tools: SessionsTools<W>,
  ctx: HandlerContext,
): Promise<D0Response> {
  if (req.args.length !== 1) return fail('name the session: d0 session wait <id> [--timeout S]');
  let budget = WAIT_ROUND_MS;
  if (req.flags.timeout !== undefined) {
    const s = typeof req.flags.timeout === 'string' ? Number(req.flags.timeout) : NaN;
    if (!Number.isFinite(s) || s <= 0 || s > WAIT_MAX_S)
      return fail(`--timeout takes seconds, above 0 and at most ${WAIT_MAX_S}`);
    budget = Math.min(budget, Math.ceil(s * 1000));
  }
  const target = targetOf(await familyOf(caller, tools.db), req.args[0]);
  if (!target) return fail(`no session ${req.args[0]} in this project - see d0 sessions`, 2);
  if (target.id === caller.sessionId) return fail('a session cannot wait for itself', 2);
  const answer = (status: string, settled: boolean): D0Response =>
    ok(
      JSON.stringify({
        id: target.id,
        status: waitWord(status).word,
        settled,
      }),
    );
  const start = tools.now();
  for (;;) {
    const row = await sessionState(tools.db, target.id);
    if (!row) return fail('that session is gone', 1);
    const { settled } = waitWord(row.status);
    const kick = tools.kicks.get(target.id);
    // Right after `new` / `send` the row may still read the idle it was: a
    // settled status counts once the session was seen working since (here,
    // or by main's feed), or after a grace.
    if (kick && !settled) kick.busy = true;
    const fresh = kick === undefined || kick.busy || tools.now() - kick.at > KICK_GRACE_MS;
    if (settled && fresh) return answer(row.status, true);
    if (tools.now() - start >= budget || ctx.expired()) return answer(row.status, false);
    await tools.sleep(WAIT_POLL_MS);
  }
}

export function sessionHandler<W>(
  tools: () => Promise<SessionsTools<W>> | SessionsTools<W>,
): (caller: D0Caller<W>, req: AgentRequest, ctx: HandlerContext) => Promise<D0Response> {
  return async (caller, req, ctx) => {
    const t = await tools();
    if (req.cmd === 'new') return sessionNew(caller, req, t, ctx);
    if (req.cmd === 'send') return sessionSend(caller, req, t, ctx);
    if (req.cmd === 'wait') return sessionWait(caller, req, t, ctx);
    return fail(`unknown command ${req.cmd} - see \`d0 session --help\``);
  };
}
