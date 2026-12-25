#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain ESM
   build script, no type annotations; typed for consumers in check-public-push.d.mts */
// The maintainer's pre-push hook (scripts/hooks/pre-push): refuses to push to the
// public repository
//
//   - a ref with the history of one of the private repositories this app once
//     lived in. Pushing a branch or a tag of those, or a merge that brings one
//     in, would publish it whole, and GitHub would take it;
//   - a new commit or tag that names someone it must not, or adds a credential
//     or a private file - in any commit, not only the last: what a later one
//     removed is published all the same.
//
//   node scripts/check-public-push.mjs [<remote url> [<remote name>]] < refs
//
// A push to another repository is none of its business, so one copy can guard
// every clone: `git config core.hooksPath <this clone>/scripts/hooks`. git hands
// the refs on stdin, `<local ref> <local sha> <remote ref> <remote sha>` a line.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { DENYLIST, checkPath, checkText, readDenylist, tokenHash } from './publish-check.mjs';
import { isMain } from './is-main.mjs';

/** The first commits of the repositories that stay private. */
export const PRIVATE_ROOTS = [
  'dade28120882f426fa577d4db25c62291d7783e4',
  'cf9243a1f24ee15160d2d79ba32844cd07df391a',
  '39e26f845eec5a99300b3e08ff7806057dde0edb',
];

/**
 * The maintainer signs commits with their own name and address, chosen for the
 * public (its `tokenHash`). Everywhere else - a file, a message, another
 * address - the denylist holds.
 */
export const MAINTAINER = 'db35deb4d580ec3a3ab5c1387da4222c0901e4d754e306b71b99057002cc7d7b';

const PUBLIC_URL = /(?:^|[:/])double0-dev\/double0(?:\.git)?\/?$/i;
const NOTHING = /^0+$/;

/** Whether a push to `url` publishes; an unknown target counts as one. */
export function isPublicRemote(url) {
  return !url || PUBLIC_URL.test(url);
}

/** Why these refs may not be pushed; empty = fine. */
export function pushProblems(
  lines,
  { cwd, privateRoots = PRIVATE_ROOTS, maintainer = MAINTAINER, denied, remote },
) {
  const signedBy = (name, email) =>
    tokenHash(email) === maintainer ? [] : checkText(`${name}\n${email}`, denied);
  const git = (...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 1024 * 1024 * 1024,
    });
  // Its cut-off history would hide which repository it is.
  if (git('rev-parse', '--is-shallow-repository').trim() === 'true')
    return ['this is a shallow clone - `git fetch --unshallow` first'];
  const problems = [];
  for (const line of lines) {
    const [ref, sha, , remoteSha] = line.trim().split(/\s+/);
    // A deleted ref pushes nothing.
    if (!sha || NOTHING.test(sha)) continue;
    // An annotated tag is an object of its own: a name, an address, a message.
    // It may point at another tag.
    let target = sha;
    while (git('cat-file', '-t', target).trim() === 'tag') {
      const tag = git('cat-file', '-p', target);
      const [, name = '', email = ''] = /^tagger (.*) <(.*)> /m.exec(tag) ?? [];
      const rest = tag.replace(/^tagger .*$/m, '');
      if (signedBy(name, email).length > 0 || checkText(rest, denied).length > 0)
        problems.push(`${ref}: the tag's author or message holds something denied`);
      target = /^object ([0-9a-f]+)$/m.exec(tag)[1];
    }
    const roots = git('rev-list', '--max-parents=0', target).trim().split('\n');
    if (roots.length !== 1 || privateRoots.includes(roots[0])) {
      problems.push(`${ref} holds history that must stay private`);
      continue;
    }
    // What the remote is known to have is public already: a new branch starts
    // from it and brings only its own commits.
    const known = [];
    if (remote && /^[\w.-]+$/.test(remote)) known.push(`--remotes=${remote}`);
    if (remoteSha && !NOTHING.test(remoteSha)) {
      try {
        git('cat-file', '-e', remoteSha);
        known.push(remoteSha);
      } catch {
        // Not fetched here: then everything is looked at.
      }
    }
    const commits = git('rev-list', target, '--not', ...known)
      .trim()
      .split('\n')
      .filter(Boolean);
    for (const commit of commits) {
      const why = new Set();
      const [an, ae, cn, ce, ...message] = git(
        'show',
        '-s',
        '--format=%an%n%ae%n%cn%n%ce%n%B',
        commit,
      ).split('\n');
      const head = [signedBy(an, ae), signedBy(cn, ce), checkText(message.join('\n'), denied)];
      if (head.flat().length > 0) why.add('its author or message');
      const names = git('show', '--format=', '--name-only', '--diff-filter=d', '-z', commit);
      for (const path of names.split('\0').filter(Boolean)) {
        if (checkPath(path) || checkText(path, denied).length > 0) why.add('a file name');
      }
      const added = git(
        'show',
        '--format=',
        '--unified=0',
        '--no-textconv',
        '--text',
        '--no-color',
        commit,
      )
        .split('\n')
        .filter((l) => l.startsWith('+'))
        .map((l) => l.slice(1))
        .join('\n');
      if (checkText(added, denied).length > 0) why.add('what it adds');
      for (const w of why) problems.push(`${ref}: commit ${commit.slice(0, 7)} - ${w} is denied`);
    }
  }
  return problems;
}

if (isMain(import.meta.url)) {
  const [, , url, remote] = process.argv;
  if (!isPublicRemote(url)) process.exit(0);
  const denied = readDenylist();
  if (!denied) {
    console.error(`✖ no ${DENYLIST} - it names what must not be published\nNothing was pushed.`);
    process.exit(1);
  }
  const problems = pushProblems(readFileSync(0, 'utf8').split('\n').filter(Boolean), {
    cwd: process.cwd(),
    remote,
    denied,
  });
  for (const p of problems) console.error(`✖ ${p}`);
  if (problems.length > 0) console.error('Nothing was pushed.');
  process.exit(problems.length > 0 ? 1 : 0);
}
