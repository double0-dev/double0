/**
 * A commit message draft as the model answered it, made into a summary and a
 * description for the commit box.
 * The answer is untrusted text: a preamble, code fences and quotes are
 * stripped, control characters and terminal escapes dropped, and both parts
 * clamped. An empty or refusal-shaped answer is an error, never a message.
 */

export const SUMMARY_MAX = 200;
export const BODY_MAX = 4_096;

export type CommitDraft = { summary: string; description: string };

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// Every C0 control but tab and newline, DEL and the C1 range.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

const PREAMBLE =
  /^(?:here(?:'s| is)|sure[,!.]|certainly[,!.]|okay[,!.]|commit message:?$|suggested commit message)/i;
const REFUSAL =
  /^(?:i(?:'m| am) (?:sorry|unable)|i can(?:no|')t|sorry,|as an ai|there (?:are|is) no (?:staged )?changes)/i;

/** A request's description may be longer than a commit body. */
export const REQUEST_BODY_MAX = 16 * 1024;

export function parseCommitDraft(raw: string, bodyMax = BODY_MAX): CommitDraft | { error: string } {
  let text = raw.replace(ANSI, '').replace(/\r\n?/g, '\n').replace(CONTROL, '');
  let lines = text.split('\n');
  // A leading "Here is the commit message:" line, and any blank lines around it.
  while (lines.length && (!lines[0].trim() || PREAMBLE.test(lines[0].trim()))) lines.shift();
  text = lines.join('\n').trim();
  // One fenced block around the whole message (```, ```text, ~~~).
  const fenced = /^(```|~~~)[\w-]*\n([\s\S]*?)\n\1\s*$/.exec(text);
  if (fenced) text = fenced[2].trim();
  lines = text.split('\n');
  const first = (lines.shift() ?? '').trim();
  const summary = unquote(first.replace(/^(?:summary|subject|title):\s*/i, ''));
  if (!summary) return { error: 'The agent returned no message.' };
  if (REFUSAL.test(summary)) return { error: 'The agent did not write a message.' };
  const description = lines
    .join('\n')
    .replace(/^\s*\n/, '')
    .replace(/^(?:body|description):\s*/i, '')
    .trimEnd();
  return {
    summary: clamp(summary.replace(/\.$/, ''), SUMMARY_MAX),
    description: clamp(description.trim() ? description : '', bodyMax),
  };
}

function unquote(s: string): string {
  const m = /^(["'`])(.*)\1$/.exec(s);
  return (m ? m[2] : s).trim();
}

function clamp(s: string, max: number): string {
  return s.length > max ? s.slice(0, max).trimEnd() : s;
}
