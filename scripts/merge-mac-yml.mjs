#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain ESM
   build script, no type annotations; typed for the tests in merge-mac-yml.d.mts */
// One latest-mac.yml out of one per architecture. The signed apps are packaged
// one at a time (electron-builder's `--prepackaged` takes one app) and each run
// writes a yml of its own, but every installed Mac reads the same file.
//
//   node scripts/merge-mac-yml.mjs <out.yml> <first.yml> <second.yml> ...
import { readFileSync, writeFileSync } from 'node:fs';
import { parseLatestYml } from './release-feed.mjs';
import { isMain } from './is-main.mjs';

/** The first document with every other one's files added to its list. */
export function mergeMacYmls(texts) {
  const docs = texts.map(parseLatestYml);
  const versions = new Set(docs.map((d) => d.version));
  if (versions.size !== 1 || versions.has(null))
    throw new Error(`not one version: ${[...versions].join(', ')}`);
  const files = docs.flatMap((d) => d.files);
  if (docs.some((d) => d.files.length === 0)) throw new Error('a yml lists no file');
  if (new Set(files.map((f) => f.url)).size !== files.length)
    throw new Error('two ymls name the same file');
  const blocks = texts.map((text) => {
    const m = /^files:\r?\n((?:[ \t-].*\r?\n)+)/m.exec(text);
    if (!m) throw new Error('a yml has no files list');
    return m[1];
  });
  return texts[0].replace(blocks[0], () => blocks.join(''));
}

export function main([out, ...inputs] = process.argv.slice(2)) {
  if (!out || inputs.length < 2) {
    console.error('usage: merge-mac-yml.mjs <out.yml> <first.yml> <second.yml> ...');
    return 2;
  }
  try {
    writeFileSync(out, mergeMacYmls(inputs.map((f) => readFileSync(f, 'utf8'))));
    return 0;
  } catch (err) {
    console.error(`✖ ${err.message}`);
    return 1;
  }
}

if (isMain(import.meta.url)) process.exit(main());
